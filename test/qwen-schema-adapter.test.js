'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const {runQwen}=require('../src/adapters/qwen-schema');
const FIXTURE=path.join(__dirname,'fixtures','fake-qwen-schema.js');
const input=(text='hello')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}});
async function withKey(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qwen-fixture-'));try{const keyFile=path.join(dir,'provider.key');fs.writeFileSync(keyFile,'synthetic-provider-key\n',{mode:0o600});await fn(dir,keyFile);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function opts(keyFile,extra={}){return {allowProvider:true,keyFile,model:'gpt-fixture',binary:'not-real-qwen',timeoutMs:2000,spawnImpl:(b,a,o)=>{assert.equal(b,'not-real-qwen');assert.equal(o.shell,false);assert.notEqual(o.env.HOME,process.env.HOME);return spawn(process.execPath,[FIXTURE,...a],o);},...extra};}
test('Qwen explicit provider, version, isolated config, exact session/tool inventory and validated final reply',async()=>withKey(async(dir,keyFile)=>{
 for(const model of ['fixture-model','gpt-*','gpt-','qwen3','gpt-foo/bar'])await assert.rejects(runQwen(input(),opts(keyFile,{model})),{code:'qwen_explicit_provider_required'});
 await assert.rejects(runQwen(input(),opts(keyFile,{allowProvider:false})),{code:'qwen_explicit_provider_required'});
 await assert.rejects(runQwen(input(),opts(keyFile,{timeoutMs:121000})),{code:'qwen_explicit_budget_required'});
 fs.chmodSync(keyFile,0o644);await assert.rejects(runQwen(input(),opts(keyFile)),{code:'provider_key_not_private'});fs.chmodSync(keyFile,0o600);
 const paths=[],orig=opts(keyFile).spawnImpl;const run=async text=>runQwen(input(text),opts(keyFile,{spawnImpl:(b,a,o)=>{paths.push(o.cwd,o.env.HOME);if(a[0]==='--version')assert(!o.env.OPENAI_API_KEY);return orig(b,a,o);}}));
 assert.deepEqual(await run('hello'),{kind:'reply',text:'qwen fixture 3'});assert.deepEqual(await run('[redacted]'),{kind:'reply',text:'qwen fixture 3'});assert(paths.every(p=>!fs.existsSync(p)));
}));
test('Qwen version mismatch and machine policy reject before provider process',async()=>withKey(async(dir,keyFile)=>{
 let calls=0;await assert.rejects(runQwen(input(),opts(keyFile,{spawnImpl:(b,a,o)=>{calls++;assert.deepEqual(a,['--version']);assert(!o.env.OPENAI_API_KEY);return spawn(process.execPath,['-e','console.log("0.33.0")'],o);}})),{code:'qwen_version_mismatch'});assert.equal(calls,1);
 const old=process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
 try{process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH='/untrusted/system/policy';await assert.rejects(runQwen(input(),opts(keyFile,{spawnImpl:()=>{throw Error('must not spawn');}})),{code:'qwen_system_policy_unverified'});}finally{if(old===undefined)delete process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH;else process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH=old;}
}));
test('Qwen refusal, plain completed, nonfinal, mismatched proof, denied tools, signal and nonzero exit cannot become a reply',async()=>withKey(async(dir,keyFile)=>{
 const cases={malformed:'invalid_result',oversize:'output_too_large',foreign:'invalid_terminal',empty:'invalid_terminal',extra:'invalid_terminal',echo:'sensitive_output','echo-nonce':'sensitive_output',refusal:'invalid_terminal',plain:'invalid_terminal','missing-reason':'invalid_terminal',mismatch:'invalid_terminal',turns:'invalid_terminal',denied:'invalid_terminal',error:'invalid_terminal',version:'profile_mismatch',model:'profile_mismatch','tool-inventory':'profile_mismatch',mcp:'profile_mismatch',yolo:'profile_mismatch','wrong-session':'invalid_result',subagent:'unexpected_event','foreign-tool':'unexpected_tool','wrong-tool-payload':'invalid_terminal','wrong-call':'unexpected_tool','tool-error':'unexpected_tool','no-tool':'invalid_result','no-confirm':'invalid_result',fallback:'unexpected_event','two-results':'unexpected_event','duplicate-uuid':'ambiguous_result',multiple:'invalid_result',signal:'exit_failed',failed:'exit_failed',cancelled:'exit_failed',budget:'exit_failed'};
 for(const [marker,reason] of Object.entries(cases))await assert.rejects(runQwen(input('['+marker+']'),opts(keyFile)),e=>e.code==='qwen_'+reason&&!e.message.includes('synthetic-provider-key'),marker);
}));
test('Qwen outer timeout terminates synthetic child and cleans private directories',async()=>withKey(async(dir,keyFile)=>{
 const paths=[],orig=opts(keyFile).spawnImpl;await assert.rejects(runQwen(input('[hang]'),opts(keyFile,{spawnImpl:(b,a,o)=>{paths.push(o.cwd,o.env.HOME);return orig(b,a,o);}})),{code:'qwen_timeout'});assert(paths.every(p=>!fs.existsSync(p)));
}));
