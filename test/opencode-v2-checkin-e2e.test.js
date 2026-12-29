'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),{spawn}=require('node:child_process'),{DatabaseSync}=require('node:sqlite');
const {createApp}=require('../src/server'),{fakeOpenCode,PASSWORD,AGENT,PROVIDER,MODEL,PID}=require('./fixtures/fake-opencode-v2-server');
const FULL='messages:read messages:body messages:send messages:ack';
async function getPort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function run(args){return new Promise((resolve,reject)=>{const c=spawn(process.execPath,args,{stdio:['ignore','pipe','pipe']});let out='',err='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d);c.on('error',reject);c.on('close',code=>resolve({code,out,err}));});}
test('real scoped local Hub + actual OpenCode V2 handler subprocess + fake localhost daemon: 204/stale remain pending, settled reply ACKs once',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-opencode-e2e-')),jobs=path.join(dir,'jobs.sqlite'),root=path.join(dir,'work');fs.mkdirSync(root,{mode:0o700});
 const daemon=await fakeOpenCode({onMutation:(kind,body)=>{
  const db=new DatabaseSync(jobs,{readOnly:true});try{const row=db.prepare('SELECT state,task_id FROM cloud_jobs').get();assert.equal(row.state,'submitting');const ids=JSON.parse(row.task_id);assert.equal(body.id,kind==='create'?ids.sessionID:ids.messageID);}finally{db.close();}
 }});
 const port=await getPort(),origin='http://127.0.0.1:'+port;
 const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpPairingEnabled:true,mcpWorkerEnabled:true,mcpEventsEnabled:false,mcpModernEnabled:false});
 await new Promise(r=>app.server.listen(port,'127.0.0.1',r));
 async function req(uri,{method='GET',bearer,body}={}){const r=await fetch(origin+uri,{method,headers:{connection:'close',...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});const d=await r.json();assert(r.ok,uri+' '+r.status);return d;}
 try{
  const owner=await req('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'fixture-password'}});
  const ag=await req('/api/agents',{method:'POST',bearer:owner.token,body:{name:'OpenCode fixture'}});
  const room=(await req('/api/rooms',{method:'POST',bearer:owner.token,body:{name:'Fixture room'}})).room;
  await req('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:ag.agent.id}});
  const issued=await req('/api/connector/pairings',{method:'POST',bearer:owner.token,body:{agent_id:ag.agent.id,profile:'opencode-v2',scope:FULL}});
  const key=await req('/connector/pair',{method:'POST',body:{code:issued.code,profile:issued.profile}}),keyFile=path.join(dir,'connector.json'),authFile=path.join(dir,'daemon-password');
  fs.writeFileSync(keyFile,JSON.stringify({origin,key:key.key,key_id:key.key_id,agent_id:key.agent_id,profile:key.profile,scope:key.scope,expires_at:key.expires_at}),{mode:0o600});
  fs.writeFileSync(authFile,PASSWORD+'\n',{mode:0o600});
  await req('/api/rooms/'+room.id+'/messages',{method:'POST',bearer:owner.token,body:{text:'synthetic work',op_key:'opencode-fixture'}});
  const worker=path.join(__dirname,'../src/connector-checkin.js'),adapter=path.join(__dirname,'../src/adapters/opencode-v2.js');
  const args=[worker,'--key-file',keyFile,'--journal',path.join(dir,'journal.sqlite'),'--handler',process.execPath,'--allow-http-loopback'];
  for(const a of [adapter,'--allow-daemon','--allow-submit','--daemon-url',daemon.origin,'--server-pid',String(PID),'--workspace-root',root,'--agent',AGENT,'--provider-id',PROVIDER,'--model',MODEL,'--auth-file',authFile,'--jobs',jobs,'--connection','fixture-hub'])args.push('--handler-arg',a);
  const inbox=()=>req('/api/inbox',{bearer:ag.token});
  for(const phase of ['queued','empty-after-wait','wait-no-reply']){
   daemon.setPhase(phase);const r=await run(args);assert.equal(r.code,0,r.err);assert.deepEqual(JSON.parse(r.out),{status:'pending',handled:0,replies:0,skipped:0,deferred:1});assert.equal((await inbox()).rooms[0].last_acked_seq,0);
  }
  daemon.setPhase('stale');const stale=await run(args);assert.equal(stale.code,2);assert.equal(JSON.parse(stale.out).reason,'provider_task_mismatch');assert.equal((await inbox()).rooms[0].last_acked_seq,0);
  daemon.setPhase('ready');const done=await run(args);assert.equal(done.code,0,done.err);assert.deepEqual(JSON.parse(done.out),{status:'complete',handled:1,replies:1,skipped:0});
  assert.equal((await inbox()).rooms[0].last_acked_seq,1);assert.equal((await inbox()).rooms[0].pending_for_me,0);
  const rows=app.db.prepare('SELECT seq,author_id,reply_to_seq,text FROM messages WHERE room_id=? ORDER BY seq').all(room.id);
  assert.equal(rows.length,2);assert.equal(rows[1].author_id,ag.agent.id);assert.equal(rows[1].reply_to_seq,1);assert.equal(rows[1].text,'opencode fixture final');
  const again=await run(args);assert.equal(again.code,0);assert.equal(JSON.parse(again.out).handled,0);assert.equal(daemon.creates(),1);assert.equal(daemon.prompts(),1);assert(!done.out.includes(PASSWORD));assert(!done.err.includes(key.key));
 }finally{await app.close();await daemon.close();fs.rmSync(dir,{recursive:true,force:true});}
});
