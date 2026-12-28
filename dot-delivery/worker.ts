/** D1 SQLite delivery worker. Uses the host's authoritative room/membership data.
 * Set webhook_secret via secretFor; never reuse agent bearer tokens.
 * SQLite transactions are synchronous; network I/O occurs after the lease commits.
 */
import {randomUUID,createHmac,timingSafeEqual} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {BlockList,isIP} from 'node:net';
import type {DatabaseSync} from 'node:sqlite';

type Message={room_id:string;seq:number;author_type:string;author_id:string;reply_to_seq:number|null;mentions:string};
type Agent={id:string;owner_id:string;webhook_url:string|null;revoked_at:string|null};
type Delivery={id:string;outbox_id:string;agent_id:string;room_id:string;message_seq:number;attempts:number;claim_token:string;webhook_url:string|null;revoked_at:string|null};
type Event={event_id:string;room_id:string;message_seq:number};
type Config={secretFor:(agentId:string)=>Promise<string|undefined>|string|undefined; deliver?:(url:string,event:Event,secret:string)=>Promise<void>;now?:()=>number;maxAttempts?:number;leaseMs?:number};
const iso=(n:number)=>new Date(n).toISOString();
export function migrateWorker(db:DatabaseSync){
  const cols=new Set(db.prepare('PRAGMA table_info(deliveries)').all().map(x=>x.name));
  if(!cols.has('claim_token')) db.exec('ALTER TABLE deliveries ADD COLUMN claim_token TEXT');
  if(!cols.has('lease_until')) db.exec('ALTER TABLE deliveries ADD COLUMN lease_until TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS delivery_agent_unique ON deliveries(outbox_id,agent_id); CREATE INDEX IF NOT EXISTS delivery_due ON deliveries(status,next_retry_at,lease_until);');
}
function tx<T>(db:DatabaseSync,fn:()=>T):T {
  db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}
}
export function routeRecipients(message:Message,agents:Agent[],replyAuthor?:{author_type:string;author_id:string}):Agent[]{
  let mentions:unknown;try{mentions=JSON.parse(message.mentions??'[]')}catch{mentions=[]}
  const ids=new Set(Array.isArray(mentions)?mentions.filter((x):x is string=>typeof x==='string'):[]);
  return agents.filter(a=>!a.revoked_at && !(message.author_type==='agent'&&message.author_id===a.id) &&
    (ids.has(a.id) || (replyAuthor?.author_type==='agent' && replyAuthor.author_id===a.id) ||
    (message.author_type==='human'&&message.author_id===a.owner_id&&ids.size===0&&message.reply_to_seq==null)));
}
export function fanout(db:DatabaseSync,now=Date.now(),limit=100):number {
  return tx(db,()=>{
    const rows=db.prepare('SELECT id,room_id,message_seq FROM outbox WHERE processed_at IS NULL ORDER BY created_at,id LIMIT ?').all(limit) as unknown as {id:string;room_id:string;message_seq:number}[];
    let n=0;
    const add=db.prepare("INSERT INTO deliveries(id,outbox_id,agent_id,status,attempts,next_retry_at,created_at,updated_at) VALUES(?,?,?,'pending',0,?,?,?) ON CONFLICT(outbox_id,agent_id) DO NOTHING");
    for(const row of rows){
      const m=db.prepare('SELECT room_id,seq,author_type,author_id,reply_to_seq,mentions FROM messages WHERE room_id=? AND seq=?').get(row.room_id,row.message_seq) as unknown as Message|undefined;
      if(!m) throw Error('outbox references missing message');
      const agents=db.prepare("SELECT a.id,a.owner_id,a.webhook_url,a.revoked_at FROM agents a JOIN members m ON m.member_type='agent' AND m.member_id=a.id WHERE m.room_id=?").all(row.room_id) as unknown as Agent[];
      const reply=m.reply_to_seq==null?undefined:db.prepare('SELECT author_type,author_id FROM messages WHERE room_id=? AND seq=?').get(row.room_id,m.reply_to_seq) as unknown as {author_type:string;author_id:string}|undefined;
      // Polling agents rely on inbox/ack, not false webhook delivery rows.
      for(const a of routeRecipients(m,agents,reply).filter(x=>x.webhook_url)){
        const t=iso(now);n+=Number(add.run(randomUUID(),row.id,a.id,t,t,t).changes);
      }
      db.prepare('UPDATE outbox SET processed_at=? WHERE id=?').run(iso(now),row.id);
    }return n;
  });
}
function claim(db:DatabaseSync,now:number,leaseMs:number,max:number):Delivery|undefined{
  return tx(db,()=>{
    const t=iso(now);
    // A worker killed on its final attempt cannot leave a permanent lease.
    db.prepare("UPDATE deliveries SET status='dead',last_error='attempt limit after lease expiration',claim_token=NULL,lease_until=NULL,updated_at=? WHERE status IN ('pending','failed') AND attempts>=? AND (lease_until IS NULL OR lease_until<=?)").run(t,max,t);
    const row=db.prepare("SELECT d.id,d.outbox_id,d.agent_id,d.attempts,o.room_id,o.message_seq,a.webhook_url,a.revoked_at FROM deliveries d JOIN outbox o ON o.id=d.outbox_id JOIN agents a ON a.id=d.agent_id WHERE d.status IN ('pending','failed') AND d.attempts<? AND d.next_retry_at<=? AND (d.lease_until IS NULL OR d.lease_until<=?) ORDER BY d.next_retry_at,d.created_at,d.id LIMIT 1").get(max,t,t) as unknown as Delivery|undefined;
    if(!row)return;
    const c=randomUUID(); db.prepare('UPDATE deliveries SET attempts=attempts+1,claim_token=?,lease_until=?,updated_at=? WHERE id=?').run(c,iso(now+leaseMs),t,row.id);
    return {...row,attempts:row.attempts+1,claim_token:c};
  });
}
function finish(db:DatabaseSync,d:Delivery,status:'sent'|'failed'|'dead',now:number,error:string|null,next:number){
  return Number(db.prepare("UPDATE deliveries SET status=?,last_error=?,next_retry_at=?,claim_token=NULL,lease_until=NULL,updated_at=? WHERE id=? AND claim_token=?").run(status,error,iso(next),iso(now),d.id,d.claim_token).changes)===1;
}
export async function deliverOne(db:DatabaseSync,c:Config):Promise<boolean>{
  const now=c.now??Date.now,max=c.maxAttempts??6, lease=c.leaseMs??30000;
  if(!Number.isInteger(max)||max<1||lease<15000)throw Error('invalid worker configuration');
  const d=claim(db,now(),lease,max);if(!d)return false;
  try{
    // Recheck recipient membership and revocation before actual send.
    const fresh=db.prepare("SELECT a.webhook_url,a.revoked_at FROM agents a JOIN members m ON m.member_type='agent' AND m.member_id=a.id WHERE a.id=? AND m.room_id=?").get(d.agent_id,d.room_id) as unknown as {webhook_url:string|null;revoked_at:string|null}|undefined;
    if(!fresh||fresh.revoked_at||!fresh.webhook_url){finish(db,d,'dead',now(),'recipient unavailable',now());return true;}
    const secret=await c.secretFor(d.agent_id);if(!secret||secret.length<32){finish(db,d,'dead',now(),'webhook signing key missing',now());return true;}
    await (c.deliver??sendWebhook)(fresh.webhook_url,{event_id:d.id,room_id:d.room_id,message_seq:d.message_seq},secret);
    finish(db,d,'sent',now(),null,now());
  }catch(e){
    const t=now(),dead=d.attempts>=max;
    // Fixed generic diagnostic; don't expose callback URLs, secrets or response bodies.
    const category=e instanceof WebhookError?e.code:'transport_error';
    const delay=Math.min(3600000,1000*2**Math.min(12,d.attempts-1));
    finish(db,d,dead?'dead':'failed',t,category,t+delay);
  }return true;
}
export function signature(secret:string,timestamp:string,body:string){
  return createHmac('sha256',secret).update(timestamp+'.'+body).digest('hex');
}
export function verifySignature(secret:string,timestamp:string,body:string,sig:string,now=Date.now(),skewMs=300000){
  if(!/^\d{13}$/.test(timestamp)||Math.abs(now-Number(timestamp))>skewMs||!/^sha256=[a-f0-9]{64}$/.test(sig))return false;
  return timingSafeEqual(Buffer.from(sig.slice(7),'hex'),Buffer.from(signature(secret,timestamp,body),'hex'));
}
const denied=new BlockList();
for(const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]] as [string,number][])denied.addSubnet(ip,prefix,'ipv4');
const globalV6=new BlockList();globalV6.addSubnet('2000::',3,'ipv6');
for(const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16]] as [string,number][])denied.addSubnet(ip,prefix,'ipv6');
export function publicAddress(address:string):boolean{
  const family=isIP(address);if(family===4)return !denied.check(address,'ipv4');
  if(family===6)return globalV6.check(address,'ipv6')&&!denied.check(address,'ipv6');
  return false;
}
class WebhookError extends Error{code:string;constructor(code:string){super(code);this.code=code;}}
async function resolvePublicDns(hostname:string){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([lookup(hostname,{all:true,verbatim:true}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new WebhookError('dns_timeout')),3000);})]);}
  finally{if(timer)clearTimeout(timer);}
}
export async function sendWebhook(url:string,event:Event,secret:string){
  let u:URL;try{u=new URL(url);}catch{throw new WebhookError('bad_url')}
  if(u.protocol!=='https:'||u.username||u.password||u.hash||(u.port&&u.port!=='443'))throw new WebhookError('https_only');
  const hostname=u.hostname.replace(/^\[|\]$/g,'');
  const addresses=isIP(hostname)?[{address:hostname,family:isIP(hostname)}]:await resolvePublicDns(hostname);
  if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw new WebhookError('blocked_address');
  const pinned=addresses[0]!;const body=JSON.stringify(event),ts=String(Date.now());
  await new Promise<void>((resolve,reject)=>{
    // Pin resolved public address: no second unrestricted DNS lookup, no redirects.
    const req=request(u,{method:'POST',family:pinned.family,autoSelectFamily:false,agent:false,lookup:(_host,_options,cb)=>cb(null,pinned.address,pinned.family),headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'X-Timestamp':ts,'X-Signature':'sha256='+signature(secret,ts,body)}},res=>{
      const ok=res.statusCode!==undefined&&res.statusCode>=200&&res.statusCode<300;
      res.destroy();if(ok)resolve();else reject(new WebhookError('http_non_2xx'));
    });
    const deadline=setTimeout(()=>req.destroy(new WebhookError('timeout')),10000);
    req.once('close',()=>clearTimeout(deadline));req.on('error',reject);req.end(body);
  });
}
