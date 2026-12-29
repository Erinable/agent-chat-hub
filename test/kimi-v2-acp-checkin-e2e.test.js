'use strict';
// Actual loopback Hub, connector, check-in and adapter processes; only fake
// Kimi executable is on PATH. No model, credentials or external API.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process'),{createApp}=require('../src/server');
const FULL='messages:read messages:body messages:send messages:ack';
async function getPort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function run(args,env){return new Promise((resolve,reject)=>{const c=spawn(process.execPath,args,{env,stdio:['ignore','pipe','pipe']});let out='',err='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d);c.on('error',reject);c.on('close',code=>resolve({code,out,err}));});}
test('Kimi exact terminal proof commits one local reply and ACK; length-shaped ACP success leaves original delivery pending',async()=>{
 const port=await getPort(),origin='http://127.0.0.1:'+port,dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-kimi-e2e-'));
 const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpPairingEnabled:true,mcpWorkerEnabled:true,mcpEventsEnabled:false,mcpModernEnabled:false});
 await new Promise(r=>app.server.listen(port,'127.0.0.1',r));
 try{
  const bin=path.join(dir,'bin');fs.mkdirSync(bin,{mode:0o700});
  fs.writeFileSync(path.join(bin,'kimi'),'#!'+process.execPath+'\n'+fs.readFileSync(path.join(__dirname,'fixtures','fake-kimi-v2-acp.js'),'utf8'),{mode:0o700});
  const pk=path.join(dir,'provider.key');fs.writeFileSync(pk,'synthetic-not-a-real-key\n',{mode:0o600});
  async function req(uri,{method='GET',bearer,body}={}){const r=await fetch(origin+uri,{method,headers:{connection:'close',...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});const d=await r.json();assert(r.ok,uri+' '+r.status);return d;}
  const owner=await req('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'fixture-password'}});
  const agent=await req('/api/agents',{method:'POST',bearer:owner.token,body:{name:'Fixture Kimi'}});
  const room=(await req('/api/rooms',{method:'POST',bearer:owner.token,body:{name:'local kimi'}})).room;
  await req('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id}});
  const issued=await req('/api/connector/pairings',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id,profile:'kimi',scope:FULL}});
  const key=await req('/connector/pair',{method:'POST',body:{code:issued.code,profile:issued.profile}});
  const kf=path.join(dir,'connector.json');fs.writeFileSync(kf,JSON.stringify({origin,key:key.key,key_id:key.key_id,agent_id:key.agent_id,profile:key.profile,scope:key.scope,expires_at:key.expires_at}),{mode:0o600});
  const args=[path.join(__dirname,'../src/connector-checkin.js'),'--key-file',kf,'--journal',path.join(dir,'journal.sqlite'),'--handler',process.execPath,'--allow-http-loopback'];
  for(const a of [path.join(__dirname,'../src/adapters/kimi-v2-acp.js'),'--allow-provider','--provider-key-file',pk,'--model','gpt-fixture','--max-wall-seconds','2'])args.push('--handler-arg',a);
  const env={...process.env,PATH:bin,HUB_TEST_SECRET:'synthetic-only'},inbox=()=>req('/api/inbox',{bearer:agent.token});
  const send=(text,op_key)=>req('/api/rooms/'+room.id+'/messages',{method:'POST',bearer:owner.token,body:{text,op_key}});
  const rows=()=>app.db.prepare('SELECT seq,author_id,reply_to_seq,text FROM messages WHERE room_id=? ORDER BY seq').all(room.id);
  await send('fixture work','work1');const done=await run(args,env);assert.equal(done.code,0,done.err);assert.deepEqual(JSON.parse(done.out),{status:'complete',handled:1,replies:1,skipped:0});
  assert.equal(rows().length,2);assert.equal(rows()[1].author_id,agent.agent.id);assert.equal(rows()[1].reply_to_seq,1);assert.equal(rows()[1].text,'kimi fixture 1');
  assert.equal((await inbox()).rooms[0].last_acked_seq,1);
  const again=await run(args,env);assert.equal(again.code,0);assert.equal(JSON.parse(again.out).handled,0);assert.equal(rows().length,2);
  await send('[failed] length stop after reply','work2');const failure=await run(args,env);assert.equal(failure.code,1);assert(!failure.err.includes('synthetic-not-a-real-key'));assert.equal(rows().length,3);
  const pending=(await inbox()).rooms[0];assert.equal(pending.last_acked_seq,2);assert.equal(pending.pending_for_me,1);
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
