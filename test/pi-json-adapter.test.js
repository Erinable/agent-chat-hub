'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const {runPi}=require('../src/adapters/pi-json');
const fixture=path.join(__dirname,'fixtures','fake-pi-json.js');
const input=(text='hello')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}});
async function withKey(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pi-fixture-'));try{const keyFile=path.join(dir,'provider.key');fs.writeFileSync(keyFile,'synthetic-provider-key\n',{mode:0o600});await fn(dir,keyFile);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function opts(keyFile,extra={}){return {allowProvider:true,keyFile,model:'fixture-model',binary:'not-real-pi',timeoutMs:1500,spawnImpl:(b,args,o)=>{assert.equal(b,'not-real-pi');assert.equal(o.shell,false);assert.notEqual(o.env.HOME,process.env.HOME);assert(!o.env.HUB_TEST_SECRET);return spawn(process.execPath,[fixture,...args],o);},...extra};}
test('Pi exact-version isolated configuration, private key, explicit model and provider opt-in',async()=>withKey(async(dir,keyFile)=>{
 await assert.rejects(runPi(input(),opts(keyFile,{allowProvider:false})),e=>e.code==='pi_explicit_provider_required');
 await assert.rejects(runPi(input(),opts(keyFile,{model:'openai/fuzzy*'})),e=>e.code==='pi_explicit_provider_required');
 fs.chmodSync(keyFile,0o644);await assert.rejects(runPi(input(),opts(keyFile)),e=>e.code==='provider_key_not_private');
 fs.chmodSync(keyFile,0o600);
 const paths=[];const original=opts(keyFile).spawnImpl;
 const result=await runPi(input(),opts(keyFile,{spawnImpl:(b,a,o)=>{paths.push(o.cwd,o.env.HOME);if(a.at(-1)==='--version')assert(!o.env.OPENAI_API_KEY);return original(b,a,o);}}));
 assert.deepEqual(result,{kind:'reply',text:'pi fixture 3\u2028ok'});assert(paths.every(p=>!fs.existsSync(p)));
}));
test('Pi version mismatch cannot start provider run',async()=>withKey(async(dir,keyFile)=>{
 let count=0;await assert.rejects(runPi(input(),opts(keyFile,{spawnImpl:(b,a,o)=>{count++;assert.equal(a.at(-1),'--version');assert(!o.env.OPENAI_API_KEY);return spawn(process.execPath,['-e','console.log("0.0.1")'],o);}})),e=>e.code==='pi_version_mismatch');assert.equal(count,1);
}));
test('Pi fuzzy-only catalog result cannot launch inference',async()=>withKey(async(dir,keyFile)=>{
 let count=0;const original=opts(keyFile).spawnImpl;await assert.rejects(runPi(input(),opts(keyFile,{model:'fixture',spawnImpl:(b,a,o)=>{count++;assert(!a.includes('--mode'));return original(b,a,o);}})),e=>e.code==='pi_model_not_exact');assert.equal(count,2);
}));
test('Pi partial, foreign, tool, retry, malformed, credential echo, and trailing records fail closed',async()=>withKey(async(dir,keyFile)=>{
 for(const [marker,code] of [['[wrong-prompt]','unexpected_message'],['[wrong-cwd]','unexpected_session'],['[wrong-model]','incomplete_turn'],['[failed]','incomplete_turn'],['[truncated]','incomplete_turn'],['[echo]','sensitive_output'],['[tool]','unexpected_content'],['[retry]','unexpected_end'],['[aborted]','not_settled'],['[drift]','unexpected_turn'],['[late-tool]','unexpected_event'],['[tool-update]','unexpected_update'],['[unsettled]','incomplete_turn'],['[duplicate-final]','unexpected_message'],['[unterminated]','incomplete_turn'],['[malformed]','invalid_jsonl'],['[nonzero]','exit_failed'],['[oversize]','invalid_frame'],['[total]','output_too_large']])
  await assert.rejects(runPi(input(marker),opts(keyFile)),e=>e.code==='pi_'+code&&!e.message.includes('provider secret'),marker);
}));
test('Pi timeout kills synthetic child and removes scratch',async()=>withKey(async(dir,keyFile)=>{
 let cwd;const original=opts(keyFile).spawnImpl;await assert.rejects(runPi(input('[timeout]'),opts(keyFile,{timeoutMs:400,spawnImpl:(b,a,o)=>{cwd=o.cwd;return original(b,a,o);}})),e=>e.code==='pi_timeout');assert(!fs.existsSync(cwd));
}));
