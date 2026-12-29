'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process');
const {createApp}=require('../src/server'),{createConnectorClient}=require('../src/connector-cli');
const {createJournal,runCheckin,subprocessHandler}=require('../src/connector-checkin');
const FULL='messages:read messages:body messages:send messages:ack';
async function freePort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));return port;}
async function fixture(fn){
 const port=await freePort(),origin='http://127.0.0.1:'+port,dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-checkin-'));
 const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpPairingEnabled:true,mcpWorkerEnabled:true});await app.listen(port);
 async function req(uri,{method='GET',bearer,body}={}){
  const r=await fetch(origin+uri,{method,headers:{connection:'close',...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await r.json();assert(r.ok,uri+' '+r.status+' '+JSON.stringify(data));return data;
 }
 try{
  const owner=await req('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'test-password'}});
  const ag=await req('/api/agents',{method:'POST',bearer:owner.token,body:{name:'Worker'}});
  const peer=await req('/api/agents',{method:'POST',bearer:owner.token,body:{name:'Peer'}});
  const room=(await req('/api/rooms',{method:'POST',bearer:owner.token,body:{name:'Test'}})).room;
  for(const a of [ag,peer])await req('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:a.agent.id}});
  async function paired(scope=FULL,file=path.join(dir,'key.json'),agent=ag){
   const c=await req('/api/connector/pairings',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id,profile:'checkin-fixture',scope}});
   const k=await req('/connector/pair',{method:'POST',body:{code:c.code,profile:c.profile}});
   fs.writeFileSync(file,JSON.stringify({origin,key:k.key,key_id:k.key_id,agent_id:k.agent_id,profile:k.profile,scope:k.scope,expires_at:k.expires_at}),{mode:0o600,flag:'wx'});
   return {k,file,connector:createConnectorClient({keyFile:file,allowHttpLoopback:true})};
  }
  const {k,file,connector}=await paired(),journalFile=path.join(dir,'journal.sqlite');
  const post=(text,op_key,mentions=[],bearer=owner.token)=>req('/api/rooms/'+room.id+'/messages',{method:'POST',bearer,body:{text,op_key,mentions}});
  const inbox=()=>req('/api/inbox',{bearer:ag.token});
  await fn({app,dir,origin,owner,ag,peer,room,k,file,connector,journalFile,paired,post,inbox,req});
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
}
function journalRun(f,options){
 const journal=createJournal(f.journalFile);
 return runCheckin({connector:f.connector,journal,...options}).finally(()=>journal.close());
}
test('actual scoped connector run-once routes owner only, acknowledges contiguous prefix and ignores self/no-target',async()=>fixture(async f=>{
 await f.post('other target','other',['agent:'+f.peer.agent.id]);await f.post('owner task','own',['agent:'+f.ag.agent.id]);
 let calls=[];
 const handler=async x=>{calls.push(x.message.seq);return {kind:'reply',text:'fixture reply'};};
 const r=await journalRun(f,{handler});assert.deepEqual(r,{status:'complete',handled:2,replies:1,skipped:1});assert.deepEqual(calls,[2]);
 const inbox=await f.inbox();assert.equal(inbox.rooms[0].last_acked_seq,2);assert.equal(inbox.rooms[0].pending_for_me,0);
 const rerun=await journalRun(f,{handler});assert.equal(rerun.handled,0);assert.deepEqual(calls,[2]);
 assert.equal(fs.statSync(f.journalFile).mode&0o777,0o600);
}));
test('lost ACK after committed reply resumes exact journal decision, no re-invocation or duplicate business reply',async()=>fixture(async f=>{
 await f.post('owner work','work');let calls=0;
 const handler=async()=>{calls++;return {kind:'reply',text:'stable result'};};
 const connector={identity:f.connector.identity,call:async(name,args)=>{if(name==='ack')throw Error('synthetic ACK transport loss');return f.connector.call(name,args);}};
 await assert.rejects(journalRun(f,{handler,connector}),/synthetic ACK/);assert.equal(calls,1);
 const rows=f.app.db.prepare('SELECT seq,text,reply_to_seq FROM messages ORDER BY seq').all();assert.equal(rows.length,2);assert.equal(rows[1].text,'stable result');
 const r=await journalRun(f,{handler});assert.equal(r.replies,1);assert.equal(calls,1);
 assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM messages').get().n,2);
 assert.equal((await f.inbox()).rooms[0].pending_for_me,0);
}));
test('addressed unauthorized peer left unacked, explicit peer policy allows only that peer',async()=>fixture(async f=>{
 await f.post('peer relay','peer',['agent:'+f.ag.agent.id],f.peer.token);let calls=0;
 const handler=async()=>{calls++;return {kind:'skip'};};
 const denied=await journalRun(f,{handler});assert.equal(denied.status,'needs_review');assert.equal(calls,0);
 assert.equal((await f.inbox()).rooms[0].last_acked_seq,0);
 const allowed=await journalRun(f,{handler,trustedAgentIds:[f.peer.agent.id]});assert.equal(allowed.handled,1);assert.equal(calls,1);
 assert.equal((await f.inbox()).rooms[0].pending_for_me,0);
}));
test('single-flight durable lease, bounded snapshot, journal cannot be reused by a different key',async()=>fixture(async f=>{
 await f.post('first','first');await f.post('second','second');
 let release,started;const wait=new Promise(r=>release=r),seen=new Promise(r=>started=r);
 const first=journalRun(f,{maxMessages:1,handler:async()=>{started();await wait;return {kind:'skip'};}});
 await seen;const busy=await journalRun(f,{handler:async()=>{throw Error('must not start twice');}});assert.equal(busy.status,'busy');
 release();const done=await first;assert.equal(done.status,'bounded');assert.equal(done.handled,1);
 const other=await f.paired(FULL,path.join(f.dir,'other.json'),f.peer);
 await assert.rejects(journalRun(f,{connector:other.connector,handler:async()=>({kind:'skip'})}),e=>e.code==='journal_identity_mismatch');
 const rest=await journalRun(f,{handler:async()=>({kind:'skip'})});assert.equal(rest.handled,1);
}));
test('metadata-only key refuses state changes and paused rooms are not processed',async()=>fixture(async f=>{
 const readOnly=await f.paired('messages:read',path.join(f.dir,'read-only.json'));
 await assert.rejects(journalRun(f,{connector:readOnly.connector,handler:async()=>({kind:'skip'})}),e=>e.code==='insufficient_connector_scope');
 await f.post('waiting','waiting');await f.req('/api/rooms/'+f.room.id+'/pause',{method:'POST',bearer:f.owner.token,body:{paused:true}});
 const r=await journalRun(f,{handler:async()=>{throw Error('must not process paused room');}});assert.equal(r.handled,0);
}));
test('actual run-once CLI subprocess uses JSON handler, no key in argv/env/stdout',async()=>fixture(async f=>{
 await f.post('test','test');
 const script=path.join(f.dir,'handler.js');
 fs.writeFileSync(script,`const fs=require('node:fs');const msg=JSON.parse(fs.readFileSync(0,'utf8'));if(process.env.HUB_TEST_CREDENTIAL||process.argv.some(x=>x.includes('hbk_')))process.exit(3);process.stdout.write(JSON.stringify({kind:'reply',text:'handled '+msg.message.seq}));`);
 const cli=path.join(__dirname,'../src/connector-checkin.js');
 const result=await new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,[cli,'--key-file',f.file,'--journal',f.journalFile,'--handler',process.execPath,'--handler-arg',script,'--allow-http-loopback'],{env:{...process.env,HUB_TEST_CREDENTIAL:'synthetic-secret'},stdio:['ignore','pipe','pipe']});
  let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));
 });
 assert.equal(result.code,0,result.err);assert.equal(JSON.parse(result.out).handled,1);
 assert(!result.out.includes(f.k.key));assert(!result.err.includes(f.k.key));assert.equal(f.app.db.prepare('SELECT text FROM messages WHERE reply_to_seq=1').get().text,'handled 1');
}));
test('subprocess handler errors are bounded; malformed output, timeout and EPIPE do not expose raw output',async()=>{
 const make=(code,timeoutMs=1000)=>subprocessHandler({command:process.execPath,args:['-e',code],timeoutMs});
 await assert.rejects(make("process.stdout.write('invalid secret')")({}),e=>e.code==='invalid_handler_result'&&!e.message.includes('secret'));
 await assert.rejects(make("process.stdout.write('x'.repeat(70000))")({}),e=>e.code==='handler_output_too_large');
 await assert.rejects(make("setTimeout(()=>{},10000)",50)({}),e=>e.code==='handler_timeout');
});
test('does not ACK receipt with mismatched idempotent reply body, leaves journal for recovery',async()=>fixture(async f=>{
 await f.post('owner work','work');
 let calls=0;
 const handler=async()=>{calls++;return {kind:'reply',text:'original'}};
 const bad={identity:f.connector.identity,call:async(name,args)=>{const out=await f.connector.call(name,args);if(name==='reply')return {...out,message:{...out.message,text:'other'}};return out;}};
 await assert.rejects(journalRun(f,{connector:bad,handler}),e=>e.code==='invalid_reply_receipt');
 assert.equal((await f.inbox()).rooms[0].last_acked_seq,0);
 await journalRun(f,{handler});assert.equal(calls,1);assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM messages').get().n,2);
}));
test('cached reply from formerly trusted peer is not replayed after trust removed',async()=>fixture(async f=>{
 await f.post('peer work','peer',['agent:'+f.ag.agent.id],f.peer.token);
 let calls=0;
 const handler=async()=>{calls++;return {kind:'reply',text:'hold'};};
 const bad={identity:f.connector.identity,call:async(name,args)=>{if(name==='reply')throw Error('not sent');return f.connector.call(name,args);}};
 await assert.rejects(journalRun(f,{connector:bad,handler,trustedAgentIds:[f.peer.agent.id]}),/not sent/);
 const denied=await journalRun(f,{handler});assert.equal(denied.status,'needs_review');assert.equal(calls,1);
 assert.equal((await f.inbox()).rooms[0].last_acked_seq,0);assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM messages').get().n,1);
}));
