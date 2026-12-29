'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process'),{createApp}=require('../src/server');
const {createConnectorClient}=require('../src/connector-cli'),{createJournal,runCheckin}=require('../src/connector-checkin');
const {parse,privateToken}=require('../src/cloud/checkin-handler');
const FULL='messages:read messages:body messages:send messages:ack';
async function getPort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function runProcess(args){
 return new Promise((resolve,reject)=>{const child=spawn(process.execPath,args,{stdio:['ignore','pipe','pipe']});let out='',err='';
  child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);child.on('error',reject);child.on('close',code=>resolve({code,out,err}));});
}
async function fixture(fn){
 const port=await getPort(),origin='http://127.0.0.1:'+port,dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-cloud-e2e-'));
 const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpPairingEnabled:true,mcpWorkerEnabled:true,mcpEventsEnabled:false,mcpModernEnabled:false});
 await new Promise(r=>app.server.listen(port,'127.0.0.1',r));
 async function req(uri,{method='GET',bearer,body}={}){
  const res=await fetch(origin+uri,{method,headers:{connection:'close',...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await res.json();assert(res.ok,uri+' '+res.status+' '+JSON.stringify(data));return data;
 }
 try{
  const owner=await req('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'fixture-password'}});
  async function roomFor(agent,name,work){
   const room=(await req('/api/rooms',{method:'POST',bearer:owner.token,body:{name}})).room;
   await req('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id}});
   await req('/api/rooms/'+room.id+'/messages',{method:'POST',bearer:owner.token,body:{text:work,op_key:'fixture-'+name}});
   return room;
  }
  async function paired(name){
   const agent=await req('/api/agents',{method:'POST',bearer:owner.token,body:{name}});
   const issued=await req('/api/connector/pairings',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id,profile:name,scope:FULL}});
   const key=await req('/connector/pair',{method:'POST',body:{code:issued.code,profile:issued.profile}}),keyFile=path.join(dir,name+'.json');
   fs.writeFileSync(keyFile,JSON.stringify({origin,key:key.key,key_id:key.key_id,agent_id:key.agent_id,profile:key.profile,scope:key.scope,expires_at:key.expires_at}),{mode:0o600});
   return {agent,key,keyFile};
  }
  await fn({app,origin,dir,req,owner,roomFor,paired});
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
}
for(const provider of ['manus','devin','factory','cursor','paseo','tembo'])test(provider+' check-in defers without ACK, waits for human and reuses one remote id through local subprocess restart',async()=>fixture(async f=>{
 const worker=path.join(__dirname,'../src/connector-checkin.js'),handler=path.join(__dirname,'fixtures','fake-cloud-checkin-handler.js');
  const {agent,key,keyFile}=await f.paired(provider),room=await f.roomFor(agent,provider,'fixture work');
  const journal=path.join(f.dir,provider+'.sqlite'),jobs=path.join(f.dir,provider+'.jobs.sqlite'),phase=path.join(f.dir,provider+'.phase'),counter=path.join(f.dir,provider+'.count');
  fs.writeFileSync(phase,'running',{mode:0o600});
  const args=[worker,'--key-file',keyFile,'--journal',journal,'--handler',process.execPath,'--allow-http-loopback'];
  for(const a of [handler,provider,jobs,phase,counter])args.push('--handler-arg',a);
  const inbox=()=>f.req('/api/inbox',{bearer:agent.token});
  for(let i=0;i<2;i++){
   const r=await runProcess(args);assert.equal(r.code,0,r.err);assert.deepEqual(JSON.parse(r.out),{status:'pending',handled:0,replies:0,skipped:0,deferred:1});
   assert.equal((await inbox()).rooms[0].last_acked_seq,0);assert.equal(fs.readFileSync(counter,'utf8'),'create\n');
  }
  fs.writeFileSync(phase,'waiting');const wait=await runProcess(args);assert.equal(wait.code,2,provider+": "+wait.err);
  assert.deepEqual(JSON.parse(wait.out),{status:'needs_review',handled:0,replies:0,skipped:0,reason:provider==='cursor'?'provider_state_unconfirmed':'provider_waiting'});
  assert.equal((await inbox()).rooms[0].last_acked_seq,0);
  fs.writeFileSync(phase,'ready');const done=await runProcess(args);assert.equal(done.code,0,done.err);
  assert.deepEqual(JSON.parse(done.out),{status:'complete',handled:1,replies:1,skipped:0});
  assert.equal((await inbox()).rooms[0].last_acked_seq,1);assert.equal((await inbox()).rooms[0].pending_for_me,0);
  const rows=f.app.db.prepare('SELECT seq,author_id,reply_to_seq,text FROM messages WHERE room_id=? ORDER BY seq').all(room.id);
  assert.equal(rows.length,2);assert.equal(rows[1].author_id,agent.agent.id);assert.equal(rows[1].reply_to_seq,1);assert.equal(rows[1].text,provider+' fixture final');
  assert(!done.out.includes(key.key));assert(!done.err.includes('synthetic-provider-token'));
  const again=await runProcess(args);assert.equal(JSON.parse(again.out).handled,0);
  assert.equal(fs.readFileSync(counter,'utf8'),'create\n');assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM messages WHERE room_id=?').get(room.id).n,2);
}));
test('defer blocks the original room gap, not a separate room; review is not skip',async()=>fixture(async f=>{
 const {agent,keyFile}=await f.paired('worker'),room1=await f.roomFor(agent,'one','pending'),room2=await f.roomFor(agent,'two','independent');
 await f.req('/api/rooms/'+room1.id+'/messages',{method:'POST',bearer:f.owner.token,body:{text:'later',op_key:'later'}});
 const connector=createConnectorClient({keyFile,allowHttpLoopback:true}),journal=createJournal(path.join(f.dir,'journal.sqlite'));
 const calls=[];
 try{
  const result=await runCheckin({connector,journal,handler:async input=>{calls.push(input.message.text);return input.message.text==='pending'?{kind:'defer',reason:'provider_pending'}:{kind:'skip'};}});
  assert.equal(result.status,'pending');assert.equal(result.deferred,1);assert.deepEqual(calls,['pending','independent']);
  const inbox=await f.req('/api/inbox',{bearer:agent.token});assert.equal(inbox.rooms.find(r=>r.room_id===room1.id).last_acked_seq,0);assert.equal(inbox.rooms.find(r=>r.room_id===room2.id).last_acked_seq,1);
  const review=await runCheckin({connector,journal,handler:async()=>({kind:'needs_review',reason:'submission_outcome_unknown'})});
  assert.equal(review.status,'needs_review');
  assert.equal((await f.req('/api/inbox',{bearer:agent.token})).rooms.find(r=>r.room_id===room1.id).last_acked_seq,0);
 }finally{journal.close();}
}));
test('actual cloud CLI is disabled without explicit network flag and private credential',()=>{
 assert.throws(()=>parse(['--provider','manus']),e=>e.code==='real_provider_disabled');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-cloud-key-'));
 try{const file=path.join(dir,'key');fs.writeFileSync(file,'synthetic-key\n',{mode:0o644});
  assert.throws(()=>privateToken(file),e=>e.code==='provider_credential_not_private');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('ambiguous create through real handler chain is never retried and original item remains unacked',async()=>fixture(async f=>{
 for(const provider of ['manus','factory','cursor','paseo','tembo']){
 const {agent,keyFile}=await f.paired(provider),room=await f.roomFor(agent,'unknown-'+provider,'fixture work');
 const phase=path.join(f.dir,provider+'.phase'),counter=path.join(f.dir,provider+'.counter');fs.writeFileSync(phase,'lose',{mode:0o600});
 const args=[path.join(__dirname,'../src/connector-checkin.js'),'--key-file',keyFile,'--journal',path.join(f.dir,provider+'.journal.sqlite'),'--handler',process.execPath,'--allow-http-loopback'];
 for(const a of [path.join(__dirname,'fixtures','fake-cloud-checkin-handler.js'),provider,path.join(f.dir,provider+'.jobs.sqlite'),phase,counter])args.push('--handler-arg',a);
 for(let i=0;i<2;i++){
  const r=await runProcess(args);assert.equal(r.code,2,r.err);assert.equal(JSON.parse(r.out).reason,'submission_outcome_unknown');
  fs.writeFileSync(phase,'ready'); // would succeed if a second create were attempted
 }
 assert.equal(fs.readFileSync(counter,'utf8'),'create\n');
 assert.equal((await f.req('/api/inbox',{bearer:agent.token})).rooms[0].last_acked_seq,0);
 assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM messages WHERE room_id=?').get(room.id).n,1);
 }
}));
