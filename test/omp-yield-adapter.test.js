'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const {runOmp}=require('../src/adapters/omp-yield');
const FIXTURE=path.join(__dirname,'fixtures','fake-omp-yield.js');
const input=(text='hello')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}});
async function withKey(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'omp-fixture-'));try{const keyFile=path.join(dir,'provider.key');fs.writeFileSync(keyFile,'synthetic-provider-key\n',{mode:0o600});await fn(dir,keyFile);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function opts(keyFile,extra={}){return {allowProvider:true,keyFile,model:'openai/fixture-model',budget:0.1,binary:'not-real-omp',timeoutMs:1500,spawnImpl:(b,a,o)=>{assert.equal(b,'not-real-omp');assert.equal(o.shell,false);assert.notEqual(o.env.HOME,process.env.HOME);return spawn(process.execPath,[FIXTURE,...a],o);},...extra};}
test('OMP exact provider model, budget, key boundary, version and isolation',async()=>withKey(async(dir,keyFile)=>{
 await assert.rejects(runOmp(input(),opts(keyFile,{allowProvider:false})),{code:'omp_explicit_provider_required'});
 for(const model of ['fixture-model','openai/*','openai/--unsafe','openai/model:high','anthropic/fixture-model'])await assert.rejects(runOmp(input(),opts(keyFile,{model})),{code:'omp_explicit_provider_required'});
 for(const budget of [0,undefined,Infinity,101])await assert.rejects(runOmp(input(),opts(keyFile,{budget})),{code:'omp_explicit_budget_required'});
 fs.chmodSync(keyFile,0o644);await assert.rejects(runOmp(input(),opts(keyFile)),{code:'provider_key_not_private'});fs.chmodSync(keyFile,0o600);
 const paths=[],original=opts(keyFile).spawnImpl;const result=await runOmp(input(),opts(keyFile,{spawnImpl:(b,a,o)=>{paths.push(o.cwd,o.env.HOME);if(a[0]==='--version')assert(!o.env.OPENAI_API_KEY);return original(b,a,o);}}));
 assert.deepEqual(result,{kind:'reply',text:'omp fixture 3'});assert(paths.every(p=>!fs.existsSync(p)));
}));
test('OMP version mismatch cannot launch the provider subprocess',async()=>withKey(async(dir,keyFile)=>{
 let calls=0;await assert.rejects(runOmp(input(),opts(keyFile,{spawnImpl:(b,a,o)=>{calls++;assert.deepEqual(a,['--version']);assert(!o.env.OPENAI_API_KEY);return spawn(process.execPath,['-e','console.log("omp/0.1.0")'],o);}})),{code:'omp_version_mismatch'});assert.equal(calls,1);
}));
test('OMP strict yield: malformed, multiple, foreign, incomplete, credential echo and all nonzero exits fail closed',async()=>withKey(async(dir,keyFile)=>{
 for(const [marker,code] of [['[malformed]','invalid_yield'],['[foreign]','invalid_yield'],['[empty]','invalid_yield'],['[extra]','invalid_yield'],['[wrong-type]','invalid_yield'],['[multiple]','invalid_yield'],['[echo]','sensitive_output'],['[echo-nonce]','sensitive_output'],['[oversize]','output_too_large'],...[1,2,3,4].map(n=>['[exit-'+n+']','exit_failed'])])
  await assert.rejects(runOmp(input(marker),opts(keyFile)),e=>e.code==='omp_'+code&&!e.message.includes('synthetic-provider-key'),marker);
}));
test('OMP outer timeout stops synthetic process and removes private directories',async()=>withKey(async(dir,keyFile)=>{
 const paths=[],original=opts(keyFile).spawnImpl;await assert.rejects(runOmp(input('[hang]'),opts(keyFile,{timeoutMs:1000,spawnImpl:(b,a,o)=>{paths.push(o.cwd,o.env.HOME);return original(b,a,o);}})),{code:'omp_timeout'});assert(paths.every(p=>!fs.existsSync(p)));
}));
