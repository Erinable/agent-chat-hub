'use strict';
// A single bounded check-in, never an installed timer, native hook or model.
// The owner supplies a handler; the host sends input as JSON data, not shell.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {spawn}=require('node:child_process');
const {createConnectorClient}=require('./connector-cli');
const LEASE_MS=30000,REQUIRED=['messages:read','messages:body','messages:send','messages:ack'];
const integer=x=>Number.isSafeInteger(x)&&x>0;
const record=x=>x&&typeof x==='object'&&!Array.isArray(x);
function stableReplyKey(agentId,roomId,seq){return 'checkin-'+crypto.createHash('sha256').update(JSON.stringify([agentId,roomId,seq])).digest('hex');}
class CheckinError extends Error{constructor(code){super(code);this.code=code;}}
function safeJournal(file){
 const dir=fs.realpathSync(path.dirname(path.resolve(file)));
 if((fs.statSync(dir).mode&0o022)!==0)throw new CheckinError('journal_parent_not_private');
 let fd;
 try{fd=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|(fs.constants.O_NOFOLLOW??0),0o600);}
 catch(e){if(e.code!=='EEXIST')throw new CheckinError('journal_unavailable');fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));}
 try{const st=fs.fstatSync(fd);if(!st.isFile()||(st.mode&0o077)!==0)throw new CheckinError('journal_not_private');}
 finally{fs.closeSync(fd);}
 return new DatabaseSync(file);
}
function createJournal(file){
 const db=safeJournal(file);
 db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),origin TEXT NOT NULL,agent_id INTEGER NOT NULL,key_id INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS lease(singleton INTEGER PRIMARY KEY CHECK(singleton=1),token TEXT NOT NULL,until_ms INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS decisions(room_id INTEGER NOT NULL,seq INTEGER NOT NULL,message_id INTEGER NOT NULL,kind TEXT NOT NULL,reply TEXT,op_key TEXT,PRIMARY KEY(room_id,seq));
 `);
 const q=(sql,...args)=>db.prepare(sql).get(...args),run=(sql,...args)=>db.prepare(sql).run(...args);
 function tx(fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
 function bind(me){
  return tx(()=>{
   const existing=q('SELECT * FROM identity WHERE singleton=1');
   if(existing&&(existing.origin!==me.origin||existing.agent_id!==me.agent_id||existing.key_id!==me.key_id))throw new CheckinError('journal_identity_mismatch');
   if(!existing)run('INSERT INTO identity VALUES(1,?,?,?)',me.origin,me.agent_id,me.key_id);
  });
 }
 function acquire(){
  return tx(()=>{
   const t=Date.now(),old=q('SELECT * FROM lease WHERE singleton=1');
   if(old&&old.until_ms>t)return null;
   const token=crypto.randomUUID();run('INSERT INTO lease VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET token=excluded.token,until_ms=excluded.until_ms',token,t+LEASE_MS);
   return token;
  });
 }
 function renew(token){
  const t=Date.now();return Number(run('UPDATE lease SET until_ms=? WHERE singleton=1 AND token=? AND until_ms>?',t+LEASE_MS,token,t).changes)===1;
 }
 function assertLease(token){if(!renew(token))throw new CheckinError('lease_lost');}
 function release(token){run('DELETE FROM lease WHERE singleton=1 AND token=?',token);}
 function decision(room,seq){return q('SELECT * FROM decisions WHERE room_id=? AND seq=?',room,seq);}
 function save(token,m,choice,opKey){
  tx(()=>{assertLease(token);run('INSERT INTO decisions VALUES(?,?,?,?,?,?)',m.room_id,m.seq,m.id,choice.kind,choice.text??null,opKey);});
 }
 function clearThrough(token,room,seq){tx(()=>{assertLease(token);run('DELETE FROM decisions WHERE room_id=? AND seq<=?',room,seq);});}
 return {bind,acquire,renew,assertLease,release,decision,save,clearThrough,close:()=>db.close()};
}
function checkIdentity(me){
 if(!record(me)||!integer(me.agent_id)||!integer(me.key_id)||typeof me.origin!=='string'||typeof me.scope!=='string'||REQUIRED.some(s=>!me.scope.split(' ').includes(s)))throw new CheckinError('insufficient_connector_scope');
}
function choiceFrom(value){
 if(!record(value)||!['reply','skip','defer','needs_review'].includes(value.kind))throw new CheckinError('invalid_handler_result');
 if(value.kind==='skip'&&Object.keys(value).length===1)return {kind:'skip'};
 if(['defer','needs_review'].includes(value.kind)&&Object.keys(value).every(k=>['kind','reason'].includes(k))&&
  typeof value.reason==='string'&&/^[a-z0-9_]{1,64}$/.test(value.reason))return {kind:value.kind,reason:value.reason};
 if(value.kind==='reply'&&Object.keys(value).every(k=>['kind','text'].includes(k))&&typeof value.text==='string'&&value.text.trim()&&value.text.length<=16000)return {kind:'reply',text:value.text};
 throw new CheckinError('invalid_handler_result');
}
function ownMessage(m,room,expected){
 if(!record(m)||m.room_id!==room||m.seq!==expected||!integer(m.id)||typeof m.text!=='string'||typeof m.addressed_to_me!=='boolean'||
 !record(m.author)||!integer(m.author.id)||!['human','agent'].includes(m.author.type))throw new CheckinError('invalid_message_prefix');
}
async function runCheckin({connector,journal,handler,trustedAgentIds=[],maxMessages=100,maxRooms=50,maxRunMs=300000}){
 if(!connector||!journal||typeof handler!=='function'||!integer(maxMessages)||maxMessages>1000||!integer(maxRooms)||maxRooms>100||!integer(maxRunMs)||maxRunMs>3600000||!Array.isArray(trustedAgentIds)||trustedAgentIds.some(x=>!integer(x)))throw new CheckinError('invalid_configuration');
 const me=await connector.identity();checkIdentity(me);journal.bind(me);
 const token=journal.acquire();
 if(!token)return {status:'busy',handled:0,replies:0,skipped:0};
 let heartbeat,leaseLost=false;
 const counters={status:'complete',handled:0,replies:0,skipped:0};
 const deadline=Date.now()+maxRunMs;
 // Renewal persists independently of request completion so a slow async
 // subprocess can't be started twice by another local check-in process.
 heartbeat=setInterval(()=>{try{if(!journal.renew(token))leaseLost=true;}catch{leaseLost=true;}},5000);heartbeat.unref();
 const assertLease=()=>{if(leaseLost)throw new CheckinError('lease_lost');journal.assertLease(token);};
 const call=async(name,args)=>{assertLease();const result=await connector.call(name,args);assertLease();return result;};
 try{
  const inbox=await call('inbox',{});
  if(!record(inbox)||!Array.isArray(inbox.rooms))throw new CheckinError('invalid_inbox');
  let rooms=0;
  roomLoop: for(const room of inbox.rooms){
   if(!record(room)||!integer(room.room_id)||!Number.isSafeInteger(room.last_acked_seq)||!Number.isSafeInteger(room.last_seq)||room.last_acked_seq<0||room.last_seq<room.last_acked_seq||!Number.isSafeInteger(room.pending_for_me)||room.pending_for_me<0)throw new CheckinError('invalid_inbox');
   journal.clearThrough(token,room.room_id,room.last_acked_seq);
   if(room.paused_at||!room.pending_for_me)continue;
   if(++rooms>maxRooms||counters.handled>=maxMessages||Date.now()>=deadline){counters.status='bounded';break;}
   let ack=room.last_acked_seq,stop=room.last_seq;
   while(ack<stop&&counters.handled<maxMessages){
    if(Date.now()>=deadline){counters.status='bounded';return counters;}
    const page=await call('read_messages',{room_id:room.room_id,after:ack,limit:Math.min(50,maxMessages-counters.handled)});
    if(page.paused_at){if(counters.status!=='pending')counters.status='paused';break;}
    if(Number.isSafeInteger(page.last_acked_seq)&&page.last_acked_seq>ack){journal.clearThrough(token,room.room_id,page.last_acked_seq);counters.status='resnapshot';return counters;}
    if(!Array.isArray(page.messages)||!page.messages.length)throw new CheckinError('empty_prefix');
    const beforePage=ack;
    for(const m of page.messages){
     if(Date.now()>=deadline){counters.status='bounded';return counters;}
     if(m.seq>stop)break; // bound the run to the opening inbox snapshot
     ownMessage(m,room.room_id,ack+1);
     let saved=journal.decision(room.room_id,m.seq);
     const isSelf=m.author.type==='agent'&&m.author.id===me.agent_id;
     if(saved&&saved.message_id!==m.id)throw new CheckinError('journal_message_mismatch');
     if(m.addressed_to_me&&!isSelf){
      // No external instruction authorizes execution. Only explicitly
      // trusted peers or the room owner reach the configured handler;
      // an unauthorized addressed item is left unacknowledged for review.
      const trusted=(m.author.type==='human'&&m.author.human===true&&m.author.owner===true)||(m.author.type==='agent'&&trustedAgentIds.includes(m.author.id));
      if(!trusted){counters.status='needs_review';return counters;}
      if(!saved){
       const choice=choiceFrom(await handler({agent_id:me.agent_id,message:m}));
       assertLease();
       // A deferred provider job has not produced a final business
       // decision. Do not journal it as final or ACK across its gap.
       if(choice.kind==='defer'){
        counters.status='pending';counters.deferred=(counters.deferred??0)+1;
        continue roomLoop; // other independent rooms can still advance
       }
       if(choice.kind==='needs_review'){counters.status='needs_review';counters.reason=choice.reason;return counters;}
       journal.save(token,m,choice,choice.kind==='reply'?stableReplyKey(me.agent_id,room.room_id,m.seq):null);
       saved=journal.decision(room.room_id,m.seq);
      }
     }
     if(saved?.kind==='reply'){
      const result=await call('reply',{room_id:room.room_id,reply_to_seq:m.seq,text:saved.reply,op_key:saved.op_key});
      if(!result?.message||result.message.author?.type!=='agent'||result.message.author?.id!==me.agent_id||result.message.reply_to_seq!==m.seq||result.message.text!==saved.reply||result.message.op_key!==saved.op_key)throw new CheckinError('invalid_reply_receipt');
      counters.replies++;
     }else counters.skipped++;
     const result=await call('ack',{room_id:room.room_id,seq:m.seq});
     if(!Number.isSafeInteger(result?.last_acked_seq)||result.last_acked_seq<m.seq)throw new CheckinError('invalid_ack_receipt');
     ack=m.seq;journal.clearThrough(token,room.room_id,result.last_acked_seq);counters.handled++;
     if(result.last_acked_seq>ack){counters.status='resnapshot';return counters;}
     if(counters.handled>=maxMessages)break;
    }
    if(ack===beforePage&&ack<stop)throw new CheckinError('nonprogressing_prefix');
   }
   if(ack<stop&&counters.handled>=maxMessages)counters.status='bounded';
  }
  return counters;
 }finally{clearInterval(heartbeat);journal.release(token);}
}
// Explicit owner-configured local subprocess. No shell, credentials in env,
// or command derived from incoming message. Output is a bounded JSON decision.
function subprocessHandler({command,args=[],cwd,timeoutMs=30000}){
 if(typeof command!=='string'||!command||!Array.isArray(args)||args.some(a=>typeof a!=='string')||!integer(timeoutMs)||timeoutMs>300000)throw new CheckinError('invalid_handler_configuration');
 return input=>new Promise((resolve,reject)=>{
  const env=Object.fromEntries(['PATH','HOME','LANG','LC_ALL','LC_CTYPE','TZ','TMPDIR'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));
  const child=spawn(command,args,{cwd,env,shell:false,stdio:['pipe','pipe','ignore']});
  let chunks=[],size=0,settled=false,timer;
  const fail=code=>{if(settled)return;settled=true;clearTimeout(timer);try{child.kill('SIGTERM');}catch{};const hard=setTimeout(()=>{try{child.kill('SIGKILL');}catch{}},500);hard.unref();reject(new CheckinError(code));};
  child.on('error',()=>fail('handler_spawn_failed'));
  child.stdin.on('error',()=>fail('handler_stdin_failed'));
  child.stdout.on('error',()=>fail('handler_stdout_failed'));
  child.stdout.on('data',c=>{size+=c.length;if(size>65536)fail('handler_output_too_large');else chunks.push(c);});
  child.on('close',code=>{if(settled)return;if(code!==0)return fail('handler_exit_failed');settled=true;clearTimeout(timer);try{resolve(choiceFrom(JSON.parse(Buffer.concat(chunks).toString('utf8'))));}catch{reject(new CheckinError('invalid_handler_result'));}});
  timer=setTimeout(()=>fail('handler_timeout'),timeoutMs);
  child.stdin.end(JSON.stringify(input)+'\n');
 });
}
function cliArgs(argv){
 const out={args:[],trustedAgentIds:[]};
 for(let i=0;i<argv.length;i++){
  const k=argv[i];if(k==='--allow-http-loopback'){out.allowHttpLoopback=true;continue;}
  const v=argv[++i];if(v===undefined)throw new CheckinError('invalid_configuration');
  if(k==='--key-file')out.keyFile=v;else if(k==='--journal')out.journalFile=v;else if(k==='--handler')out.command=v;
  else if(k==='--handler-arg')out.args.push(v);else if(k==='--trusted-agent')out.trustedAgentIds.push(Number(v));
  else if(k==='--max-messages')out.maxMessages=Number(v);else if(k==='--max-run-ms')out.maxRunMs=Number(v);else if(k==='--handler-timeout-ms')out.timeoutMs=Number(v);
  else throw new CheckinError('invalid_configuration');
 }
 if(!out.keyFile||!out.journalFile||!out.command||path.resolve(out.keyFile)===path.resolve(out.journalFile))throw new CheckinError('invalid_configuration');
 return out;
}
async function main(argv=process.argv.slice(2)){
 const options=cliArgs(argv),connector=createConnectorClient(options),journal=createJournal(options.journalFile);
 try{const result=await runCheckin({...options,connector,journal,handler:subprocessHandler(options)});console.log(JSON.stringify(result));if(result.status==='needs_review')process.exitCode=2;return result;}
 finally{journal.close();}
}
if(require.main===module)main().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof CheckinError?e.code:'connector_failed'}));process.exitCode=1;});
module.exports={CheckinError,createJournal,runCheckin,subprocessHandler,stableReplyKey};
