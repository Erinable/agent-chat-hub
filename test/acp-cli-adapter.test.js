'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');
const {PLATFORM_PROFILES}=require('../src/acp-client'),{runAcpReply}=require('../src/adapters/acp-cli');
const fixture=path.join(__dirname,'fixtures','fake-acp-agent.js');
const input=(text='hello')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}});
function fake(profile){return (b,a,o)=>{assert.equal(b,PLATFORM_PROFILES[profile].command);assert.deepEqual(a,PLATFORM_PROFILES[profile].args);assert.equal(fs.readdirSync(o.cwd).length,0);return spawn(process.execPath,[fixture],o);};}
test('four documented profiles all use the same local ACP harness and no actual provider',async()=>{
 for(const profile of Object.keys(PLATFORM_PROFILES)){
  const r=await runAcpReply(input(),{profile,spawnImpl:fake(profile),timeoutMs:1000});
  assert.deepEqual(r,{kind:'reply',text:'hello world'});
 }
 await assert.rejects(runAcpReply(input(),{profile:'unknown'}),e=>e.code==='invalid_acp_configuration');
});
test('permission default-deny and foreign session updates cannot enter reply',async()=>{
 const profile='fx',opts={profile,spawnImpl:fake(profile),timeoutMs:1000};
 assert.equal((await runAcpReply(input('[permission]'),opts)).text,'permission:selected:deny');
 assert.equal((await runAcpReply(input('[foreign]'),opts)).text,'hello world');
});
test('initialize success is not auth/session success; failed session never replies',async()=>{
 const script=`const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}}));else if(m.method==='session/new'){if(m.params.mcpServers.length)process.exit(8);console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'auth required (synthetic private detail)'}}));}})`;
 await assert.rejects(runAcpReply(input(),{profile:'kiro',spawnImpl:(_b,_a,o)=>spawn(process.execPath,['-e',script],o),timeoutMs:1000}),e=>e.code==='acp_session_or_turn_failed'&&!e.message.includes('private'));
});
test('crash, timeout and invalid input fail closed',async()=>{
 const opts={profile:'cline',spawnImpl:fake('cline'),timeoutMs:100};
 await assert.rejects(runAcpReply(input('[crash]'),opts),e=>e.code==='acp_exit_failed');
 await assert.rejects(runAcpReply(input('[hang]'),opts),e=>e.code==='acp_timeout');
 await assert.rejects(runAcpReply({...input(),message:{...input().message,addressed_to_me:false}},opts),e=>e.code==='invalid_message');
});
test('actual CLI with fake fx in isolated PATH, only fixture is executed',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-acp-fake-bin-'));
 try{
  fs.writeFileSync(path.join(dir,'fx'),'#!'+process.execPath+'\n'+fs.readFileSync(fixture,'utf8'),{mode:0o700});
  const cli=path.join(__dirname,'../src/adapters/acp-cli.js');
  const result=await new Promise((resolve,reject)=>{
   const p=spawn(process.execPath,[cli,'--profile','fx'],{env:{...process.env,PATH:dir},stdio:['pipe','pipe','pipe']});
   let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));p.stdin.end(JSON.stringify(input()));
  });
  assert.equal(result.code,0,result.err);assert.deepEqual(JSON.parse(result.out),{kind:'reply',text:'hello world'});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('bounded total ACP update output never becomes an oversized Hub reply',async()=>{
 const script=`const rl=require('node:readline').createInterface({input:process.stdin});const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');rl.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1}});else if(m.method==='session/new')send({id:m.id,result:{sessionId:'session'}});else if(m.method==='session/prompt'){for(let i=0;i<4;i++)send({method:'session/update',params:{sessionId:'session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'X'.repeat(750000)}}}});send({id:m.id,result:{stopReason:'end_turn'}});}})`;
 await assert.rejects(runAcpReply(input(),{profile:'fx',spawnImpl:(_b,_a,o)=>spawn(process.execPath,['-e',script],o),timeoutMs:1000}),e=>e.code==='acp_output_too_large');
});
