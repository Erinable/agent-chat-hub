'use strict';
// Actual local Hub -> paired connector -> check-in subprocess -> adapter ->
// original fake provider subprocess -> committed reply -> contiguous ACK.
// No real provider binary can resolve: PATH contains fixture executables only.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {spawn}=require('node:child_process'),{createApp}=require('../src/server');
const FULL='messages:read messages:body messages:send messages:ack';
async function getPort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function runProcess(command,args,env){
 return new Promise((resolve,reject)=>{
  const child=spawn(command,args,{env,stdio:['ignore','pipe','pipe']});let out='',err='';
  child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);child.on('error',reject);
  child.on('close',code=>resolve({code,out,err}));
 });
}
test('eight named CLI profiles plus Codex app-server complete local scoped Hub reply and ACK through real subprocess chain',async()=>{
 const port=await getPort(),origin='http://127.0.0.1:'+port,dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-provider-e2e-'));
 const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpPairingEnabled:true,mcpWorkerEnabled:true,mcpEventsEnabled:false,mcpModernEnabled:false});
 await new Promise(r=>app.server.listen(port,'127.0.0.1',r));
 async function req(uri,{method='GET',bearer,body}={}){
  const res=await fetch(origin+uri,{method,headers:{connection:'close',...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await res.json();assert(res.ok,uri+' '+res.status+' '+JSON.stringify(data));return data;
 }
 try{
  const binDir=path.join(dir,'bin');fs.mkdirSync(binDir,{mode:0o700});
  function fake(name,fixture){fs.writeFileSync(path.join(binDir,name),'#!'+process.execPath+'\n'+fs.readFileSync(path.join(__dirname,'fixtures',fixture),'utf8'),{mode:0o700});}
  fake('codex','fake-codex-cli.js');fake('pi','fake-pi-json.js');fake('omp','fake-omp-yield.js');
  const appBin=path.join(dir,'app-bin'),appHome=path.join(dir,'app-home');fs.mkdirSync(appBin,{mode:0o700});fs.mkdirSync(appHome,{mode:0o700});
  fs.writeFileSync(path.join(appBin,'codex'),'#!'+process.execPath+'\n'+fs.readFileSync(path.join(__dirname,'fixtures','fake-codex-app-server.js'),'utf8'),{mode:0o700});fake('claude','fake-claude-code-cli.js');
  for(const name of ['fx','kiro-cli','cline','agy'])fake(name,'fake-acp-agent.js');
  const providerKey=path.join(dir,'fake-provider.key');fs.writeFileSync(providerKey,'synthetic-provider-key\n',{mode:0o600});
  const owner=await req('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'fixture-password'}});
  const worker=path.join(__dirname,'../src/connector-checkin.js'),adapter=name=>path.join(__dirname,'../src/adapters',name+'.js');
  const profiles=[
   {name:'codex',args:[adapter('codex-cli')],reply:'回执 1'},
   {name:'codex-app-server',args:[adapter('codex-app-server'),'--allow-provider','--codex-home',appHome,'--model','fixture-model'],reply:'app-server fixture final',fixturePath:appBin},
   {name:'pi',args:[adapter('pi-json'),'--allow-provider','--provider-key-file',providerKey,'--model','fixture-model'],reply:'pi fixture 1\u2028ok'},
   {name:'omp',args:[adapter('omp-yield'),'--allow-provider','--provider-key-file',providerKey,'--model','openai/fixture-model','--max-cost-usd','0.1'],reply:'omp fixture 1'},
   {name:'claude-code',args:[adapter('claude-code-cli'),'--provider-key-file',providerKey,'--max-budget-usd','0.1'],reply:'claude fixture 1'},
   ...['fx','kiro','cline','antigravity'].map(profile=>({name:profile,args:[adapter('acp-cli'),'--profile',profile],reply:'hello world'})),
  ];
  for(const profile of profiles){
   const agent=await req('/api/agents',{method:'POST',bearer:owner.token,body:{name:'Fixture '+profile.name}});
   const room=(await req('/api/rooms',{method:'POST',bearer:owner.token,body:{name:'Room '+profile.name}})).room;
   await req('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id}});
   const issued=await req('/api/connector/pairings',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id,profile:profile.name,scope:FULL}});
   const key=await req('/connector/pair',{method:'POST',body:{code:issued.code,profile:issued.profile}});
   const keyFile=path.join(dir,profile.name+'.json'),journal=path.join(dir,profile.name+'.sqlite');
   fs.writeFileSync(keyFile,JSON.stringify({origin,key:key.key,key_id:key.key_id,agent_id:key.agent_id,profile:key.profile,scope:key.scope,expires_at:key.expires_at}),{mode:0o600});
   await req('/api/rooms/'+room.id+'/messages',{method:'POST',bearer:owner.token,body:{text:'fixture work',op_key:'fixture-'+profile.name}});
   const args=[worker,'--key-file',keyFile,'--journal',journal,'--handler',process.execPath,'--allow-http-loopback'];
   for(const a of profile.args)args.push('--handler-arg',a);
   const result=await runProcess(process.execPath,args,{...process.env,PATH:profile.fixturePath??binDir,HUB_TEST_SECRET:'synthetic-only'});
   assert.equal(result.code,0,profile.name+' '+result.err);assert.deepEqual(JSON.parse(result.out),{status:'complete',handled:1,replies:1,skipped:0},profile.name);
   assert(!result.out.includes(key.key));assert(!result.err.includes(key.key));assert(!result.out.includes('synthetic-provider-key'));
   const rows=app.db.prepare('SELECT seq,author_id,author_type,reply_to_seq,text FROM messages WHERE room_id=? ORDER BY seq').all(room.id);
   assert.equal(rows.length,2);assert.equal(rows[1].author_type,'agent');assert.equal(rows[1].author_id,agent.agent.id);assert.equal(rows[1].reply_to_seq,1);assert.equal(rows[1].text,profile.reply);
   const inbox=await req('/api/inbox',{bearer:agent.token});assert.equal(inbox.rooms[0].last_acked_seq,1);assert.equal(inbox.rooms[0].pending_for_me,0);
   // Restarted worker has no pending work, not another model invocation.
   const again=await runProcess(process.execPath,args,{...process.env,PATH:profile.fixturePath??binDir});
   assert.equal(again.code,0,profile.name+' '+again.err);assert.equal(JSON.parse(again.out).handled,0);
   assert.equal(app.db.prepare('SELECT COUNT(*) n FROM messages WHERE room_id=?').get(room.id).n,2);
   if(['codex','codex-app-server','pi','omp'].includes(profile.name)){
    await req('/api/rooms/'+room.id+'/messages',{method:'POST',bearer:owner.token,body:{text:'[failed] synthetic provider turn',op_key:'fixture-provider-failure-'+profile.name}});
    const failure=await runProcess(process.execPath,args,{...process.env,PATH:profile.fixturePath??binDir});
    assert.equal(failure.code,1);
    assert(!failure.err.includes('synthetic provider secret'));
    const pending=await req('/api/inbox',{bearer:agent.token});
    // Prior own reply can be skipped; the failed owner work is not ACKed.
    assert.equal(pending.rooms[0].last_acked_seq,2);assert.equal(pending.rooms[0].pending_for_me,1);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM messages WHERE room_id=?').get(room.id).n,3);
   }

  }
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
