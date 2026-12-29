'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');
const {runClaude,argsFor,readProviderKey}=require('../src/adapters/claude-code-cli');
const fixture=path.join(__dirname,'fixtures','fake-claude-code-cli.js');
const input=(text='hello')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}});
async function withKey(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-fixture-'));try{const keyFile=path.join(dir,'provider.key');fs.writeFileSync(keyFile,'synthetic-provider-key\n',{mode:0o600});await fn(dir,keyFile);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function fakeSpawn(binary,args,opts){assert.equal(binary,'not-real-claude');assert.deepEqual(args,argsFor(0.1));assert.equal(opts.shell,false);return spawn(process.execPath,[fixture,...args],opts);}
function run(text,keyFile,timeoutMs=1000){return runClaude(input(text),{keyFile,budget:0.1,binary:'not-real-claude',timeoutMs,spawnImpl:fakeSpawn});}
test('bare key auth requires owner private file and explicit finite budget',async()=>withKey(async(dir,keyFile)=>{
 assert.equal(readProviderKey(keyFile),'synthetic-provider-key');
 fs.chmodSync(keyFile,0o644);assert.throws(()=>readProviderKey(keyFile),e=>e.code==='provider_key_not_private');
 fs.chmodSync(keyFile,0o600);assert.throws(()=>argsFor(undefined),e=>e.code==='explicit_budget_required');
 await assert.rejects(runClaude(input(),{keyFile,budget:0}),e=>e.code==='explicit_budget_required');
 const result=await run('hello',keyFile);assert.deepEqual(result,{kind:'reply',text:'claude fixture 3'});
}));
test('provider print-mode failure, malformed output, multi-turn, empty, key echo and exit fail closed',async()=>withKey(async(dir,keyFile)=>{
 for(const [marker,code] of [['[failed]','claude_turn_failed'],['[multiple]','claude_unexpected_turn'],['[echo]','claude_sensitive_output'],['[empty]','claude_incomplete_turn'],['[malformed]','claude_invalid_result'],['[nonzero]','claude_exit_failed']])
  await assert.rejects(run(marker,keyFile),e=>e.code===code&&!e.message.includes('synthetic-provider-key'));
}));
test('subprocess timeout/output cap sanitized and scratch removed',async()=>withKey(async(dir,keyFile)=>{
 let cwd;const opts={keyFile,budget:0.1,binary:'not-real-claude',timeoutMs:100,spawnImpl:(b,a,o)=>{cwd=o.cwd;return fakeSpawn(b,a,o);}};
 await assert.rejects(runClaude(input('[timeout]'),opts),e=>e.code==='claude_timeout');assert(!fs.existsSync(cwd));
 await assert.rejects(run('[oversize]',keyFile),e=>e.code==='claude_output_too_large');
}));
test('actual adapter CLI fake PATH, explicit key file and cost cap, no real API or credentials printed',async()=>withKey(async(dir,keyFile)=>{
 const bin=path.join(dir,'claude');fs.writeFileSync(bin,'#!'+process.execPath+'\n'+fs.readFileSync(fixture,'utf8'),{mode:0o700});
 const cli=path.join(__dirname,'../src/adapters/claude-code-cli.js');
 const result=await new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,[cli,'--provider-key-file',keyFile,'--max-budget-usd','0.1'],{env:{...process.env,PATH:dir,HUB_TEST_SECRET:'synthetic-only',ANTHROPIC_API_KEY:'not-used'},stdio:['pipe','pipe','pipe']});
  let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));p.stdin.end(JSON.stringify(input()));
 });
 assert.equal(result.code,0,result.err);assert.deepEqual(JSON.parse(result.out),{kind:'reply',text:'claude fixture 3'});assert(!result.out.includes('synthetic-provider-key'));
}));
