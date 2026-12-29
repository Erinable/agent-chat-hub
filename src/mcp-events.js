'use strict';
// Durable, scoped MCP Events for eligible inbox work. No message contents
// enter event payloads. Application ACK remains an independent operation.
const crypto=require('node:crypto');
const {tx}=require('./db');
const {pendingCount}=require('./wake-probe');
const {CallbackError,reasonOf,signingKey,storageKey,parseDestination,publicHttpsPost,encodeSigned,verifyCallback,seal,unseal}=require('./mcp-event-transport');
const EVENT='hub.inbox.pending',EVENT_SCOPE='events:subscribe';
const RETENTION=30*86400000;
const TTL=86400000,VERIFY_TTL=600000,ROTATION=300000,LEASE=30000,MAX=6;
const iso=t=>new Date(t).toISOString();
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const record=x=>x&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,keys)=>record(x)&&Object.keys(x).every(k=>keys.includes(k));
const integer=x=>Number.isSafeInteger(x)&&x>0;
const schema=(properties,required)=>({type:'object',properties,required,additionalProperties:false});
const eventDef={name:EVENT,description:'New eligible work in the bound agent inbox. The notification is metadata only; use scoped inbox/read tools and acknowledge handled messages separately.',delivery:['webhook'],
 inputSchema:schema({agent_id:{type:'integer',minimum:1}},['agent_id']),
 payloadSchema:schema({agent_id:{type:'integer',minimum:1},generation:{type:'integer',minimum:1},reason:{type:'string',enum:['message','resume','join']}},['agent_id','generation','reason'])};
class EventRpcError extends Error{
 constructor(code,message,data){super(message);this.rpc={code,message,...(data?{data}:{})};}
}
const invalid=()=>new EventRpcError(-32602,'Invalid event arguments');
const denied=()=>new EventRpcError(-32602,'Event not authorized');
const callback=e=>new EventRpcError(-32015,'CallbackEndpointError',{reason:reasonOf(e)});
function capable(p){return !!p&&p.scope.split(' ').includes(EVENT_SCOPE)&&p.scope.split(' ').includes('messages:read');}
function createMcpEvents({db,key,principalFor,transport=publicHttpsPost,now=Date.now}){
 const cipherKey=storageKey(key);
 db.exec(`
 CREATE TABLE IF NOT EXISTS mcp_event_subs(
 id TEXT PRIMARY KEY,principal_kind TEXT NOT NULL,principal_id INTEGER NOT NULL,agent_id INTEGER NOT NULL,
 encrypted TEXT,secret_hash TEXT,verified_ms INTEGER NOT NULL DEFAULT 0,
 expires_ms INTEGER NOT NULL DEFAULT 0,revoked_ms INTEGER,revision INTEGER NOT NULL DEFAULT 1
 );
 CREATE INDEX IF NOT EXISTS mcp_event_sub_agent ON mcp_event_subs(agent_id,expires_ms);
 CREATE TABLE IF NOT EXISTS mcp_event_deliveries(
 id TEXT PRIMARY KEY,sub_id TEXT NOT NULL REFERENCES mcp_event_subs(id),
 agent_id INTEGER NOT NULL,room_id INTEGER NOT NULL,generation INTEGER NOT NULL,
 reason TEXT NOT NULL,occurred_ms INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
 attempts INTEGER NOT NULL DEFAULT 0,due_ms INTEGER NOT NULL,
 lease_until INTEGER,claim_token TEXT,last_error TEXT,
 UNIQUE(sub_id,generation)
 );
 CREATE INDEX IF NOT EXISTS mcp_event_due ON mcp_event_deliveries(status,due_ms,lease_until);
 `);
 const q=(sql,...p)=>db.prepare(sql).get(...p),qa=(sql,...p)=>db.prepare(sql).all(...p),run=(sql,...p)=>db.prepare(sql).run(...p);
 const get=id=>q('SELECT * FROM mcp_event_subs WHERE id=?',id);
 const live=(s,t=now())=>s&&s.revoked_ms===null&&s.expires_ms>t&&s.encrypted;
 const freshPrincipal=s=>{const p=principalFor(s.principal_kind,s.principal_id);return capable(p)&&p.id===s.agent_id?p:null;};
 const response=s=>({id:s.id,refreshBefore:iso(s.expires_ms),cursor:null,truncated:false});
 function args(p,params,subscribe){
  if(!capable(p))throw denied();
  if(!exact(params,subscribe?['name','arguments','delivery','cursor','ttlMs']:['name','arguments','delivery'])||params.name!==EVENT||
     !exact(params.arguments,['agent_id'])||params.arguments.agent_id!==p.id||!exact(params.delivery,subscribe?['mode','url','secret']:['mode','url'])||
     params.delivery.mode!=='webhook'||typeof params.delivery.url!=='string')throw invalid();
  if(subscribe&&((params.cursor!=null)||(params.ttlMs!=null&&(!integer(params.ttlMs)||params.ttlMs<1000))||!signingKey(params.delivery.secret)))throw invalid();
  let dest;try{dest=parseDestination(params.delivery.url).u.href;}catch(e){throw callback(e);}
  const id='sub_'+hash(JSON.stringify([p.credential_kind,p.credential_id,EVENT,p.id,dest])).slice(0,40);
  return {id,url:dest,secret:params.delivery.secret,ttl:Math.min(params.ttlMs??TTL,TTL)};
 }
 const inflight=new Map();
 async function subscribe(p,params,reauth){
  const a=args(p,params,true),secretHash=hash(a.secret);
  // Serialize refreshes of one identity in-process, while avoiding duplicate
  // challenge sends on concurrent identical initial requests.
  const prev=inflight.get(a.id);
  if(prev){await prev.catch(()=>{});const current=reauth();if(!capable(current))throw denied();return subscribe(current,params,reauth);}
  const work=(async()=>{
   const existing=get(a.id),t=now(),revision=existing?.revision;
   const count=q('SELECT COUNT(*) n FROM mcp_event_subs WHERE agent_id=? AND expires_ms>? AND revoked_ms IS NULL AND id<>?',p.id,t,a.id).n;
   if(count>=5)throw new EventRpcError(-32602,'Subscription limit reached');
   // Only a still-active subscription with matching secret gets cached
   // proof; secret rotation and unsubscribe always require fresh proof.
   const cached=live(existing,t)&&existing.secret_hash===secretHash&&existing.verified_ms+VERIFY_TTL>t;
   if(!cached)try{await verifyCallback({id:a.id,url:a.url,secret:a.secret,transport,now:t});}catch(e){throw callback(e);}
   return tx(db,()=>{
    const current=reauth();
    if(!capable(current)||current.credential_kind!==p.credential_kind||current.credential_id!==p.credential_id||current.id!==p.id)throw denied();
    const n=now(),latest=get(a.id);
    if(latest?.revision!==revision)throw new EventRpcError(-32602,'Subscription changed during verification; retry explicitly');
    if(q('SELECT COUNT(*) n FROM mcp_event_subs WHERE agent_id=? AND expires_ms>? AND revoked_ms IS NULL AND id<>?',p.id,n,a.id).n>=5)throw new EventRpcError(-32602,'Subscription limit reached');
    const deadline=Math.min(n+a.ttl,current.expires_ms);
    if(!Number.isFinite(deadline)||deadline<=n)throw denied();
    let info={url:a.url,secret:a.secret};
    if(live(latest,n)){
     const old=unseal(cipherKey,a.id,latest.encrypted);
     if(old.secret!==a.secret)info={...info,previousSecret:old.secret,previousUntil:n+ROTATION};
     else if(old.previousUntil>n)info={...info,previousSecret:old.previousSecret,previousUntil:old.previousUntil};
    }
    run(`INSERT INTO mcp_event_subs(id,principal_kind,principal_id,agent_id,encrypted,secret_hash,verified_ms,expires_ms,revoked_ms,revision)
     VALUES(?,?,?,?,?,?,?,?,NULL,1) ON CONFLICT(id) DO UPDATE SET encrypted=excluded.encrypted,secret_hash=excluded.secret_hash,
     verified_ms=excluded.verified_ms,expires_ms=excluded.expires_ms,revoked_ms=NULL,revision=revision+1`,
     a.id,p.credential_kind,p.credential_id,p.id,seal(cipherKey,a.id,info),secretHash,cached?existing.verified_ms:n,deadline);
    return response(get(a.id));
   });
  })();
  inflight.set(a.id,work);
  try{return await work;}finally{if(inflight.get(a.id)===work)inflight.delete(a.id);}
 }
 function unsubscribe(p,params){
  const a=args(p,params,false),t=now();
  return tx(db,()=>{
   run(`INSERT INTO mcp_event_subs(id,principal_kind,principal_id,agent_id,revoked_ms) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET encrypted=NULL,secret_hash=NULL,revoked_ms=excluded.revoked_ms,expires_ms=0,revision=revision+1`,
    a.id,p.credential_kind,p.credential_id,p.id,t);
   run("UPDATE mcp_event_deliveries SET status='cancelled',claim_token=NULL,lease_until=NULL,last_error='unsubscribed' WHERE sub_id=? AND status IN ('pending','failed')",a.id);
   return {};
  });
 }
 // Called inside the transaction that increments wake generation, only for
 // newly routed or newly eligible work. Never scan/reconstruct missing events.
 function enqueue(agentId,roomId,generation,reason){
  const t=now();
  for(const sub of qa('SELECT * FROM mcp_event_subs WHERE agent_id=? AND revoked_ms IS NULL AND expires_ms>?',agentId,t)){
   if(!freshPrincipal(sub))continue;
   const id='evt_'+crypto.randomUUID();
   run(`INSERT INTO mcp_event_deliveries(id,sub_id,agent_id,room_id,generation,reason,occurred_ms,due_ms)
     VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(sub_id,generation) DO NOTHING`,id,sub.id,agentId,roomId,generation,reason,t,t);
  }
 }
 let lastPrune=0;
 function claim(){
  const t=now();
  return tx(db,()=>{
   if(t-lastPrune>=60000){
    // Terminal diagnostics retained for thirty days; expired credentials
    // stop delivering immediately, and old encrypted destinations are purged.
    run("DELETE FROM mcp_event_deliveries WHERE status IN ('sent','dead','cancelled') AND due_ms<=?",t-RETENTION);
    run(`DELETE FROM mcp_event_subs WHERE COALESCE(revoked_ms,expires_ms)<=?
      AND NOT EXISTS (SELECT 1 FROM mcp_event_deliveries d WHERE d.sub_id=mcp_event_subs.id)`,t-RETENTION);
    lastPrune=t;
   }
   run("UPDATE mcp_event_deliveries SET status='dead',claim_token=NULL,lease_until=NULL,last_error='attempt_limit' WHERE status IN ('pending','failed') AND attempts>=? AND (lease_until IS NULL OR lease_until<=?)",MAX,t);
   const row=q(`SELECT * FROM mcp_event_deliveries WHERE status IN ('pending','failed') AND attempts<?
      AND due_ms<=? AND (lease_until IS NULL OR lease_until<=?) ORDER BY due_ms,occurred_ms,id LIMIT 1`,MAX,t,t);
   if(!row)return null;
   const token=crypto.randomUUID();
   run('UPDATE mcp_event_deliveries SET claim_token=?,lease_until=?,attempts=attempts+1 WHERE id=?',token,t+LEASE,row.id);
   return {...row,claim_token:token,attempts:row.attempts+1};
  });
 }
 function finish(row,status,error=null,due=now()){
  run('UPDATE mcp_event_deliveries SET status=?,last_error=?,due_ms=?,claim_token=NULL,lease_until=NULL WHERE id=? AND claim_token=?',status,error,due,row.id,row.claim_token);
 }
 async function deliverOne(){
  const row=claim();if(!row)return false;
  try{
   const sub=get(row.sub_id),p=live(sub)?freshPrincipal(sub):null;
   if(!p){finish(row,'cancelled','subscription_unavailable');return true;}
   // Suppress a stale wake that no longer has pending eligible work in
   // its specific room (paused, removed or already ACKed). Resume enqueues
   // its own new generation; the prior event is not replayed.
   if(!pendingCount(db,p,row.room_id)){finish(row,'cancelled','no_pending_work');return true;}
   const info=unseal(cipherKey,sub.id,sub.encrypted);
   const payload={eventId:row.id,name:EVENT,timestamp:iso(row.occurred_ms),data:{agent_id:row.agent_id,generation:row.generation,reason:row.reason},cursor:null};
   const t=now(),signed=encodeSigned({subscriptionId:sub.id,eventId:row.id,secret:info.secret,payload,now:t});
   if(info.previousUntil>t&&signingKey(info.previousSecret)){
    const previous=encodeSigned({subscriptionId:sub.id,eventId:row.id,secret:info.previousSecret,payload,now:t});
    signed.headers['webhook-signature']+=' '+previous.headers['webhook-signature'];
   }
   const res=await transport(info.url,signed.body,signed.headers,{readChallenge:false});
   if(res.status>=200&&res.status<300){finish(row,'sent');return true;}
   if([410,413].includes(res.status)){finish(row,'dead','http_'+res.status);return true;}
   throw new CallbackError('http_non_2xx');
  }catch(e){finish(row,row.attempts>=MAX?'dead':'failed',reasonOf(e),now()+Math.min(3600000,1000*2**Math.min(12,row.attempts-1)));}
  return true;
 }
 return {list:p=>({events:capable(p)?[eventDef]:[]}),subscribe,unsubscribe,enqueue,deliverOne};
}
module.exports={createMcpEvents,EVENT,EVENT_SCOPE,EventRpcError,capable};
