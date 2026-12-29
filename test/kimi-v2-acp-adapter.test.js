'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const {runKimi}=require('../src/adapters/kimi-v2-acp');
const FIXTURE=path.join(__dirname,'fixtures','fake-kimi-v2-acp.js');
const input=(text='hello')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}});
async function withKey(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kimi-fixture-'));try{const keyFile=path.join(dir,'provider.key');fs.writeFileSync(keyFile,'synthetic-not-a-real-key\n',{mode:0o600});await fn(dir,keyFile);}finally{fs.rmSync(dir,{recursive:true,force:true});}}
function opts(keyFile,extra={}){return {allowProvider:true,keyFile,model:'gpt-fixture',binary:'not-real-kimi',timeoutMs:2500,spawnImpl:(b,a,o)=>{assert.equal(b,'not-real-kimi');assert.notEqual(o.env.HOME,process.env.HOME);return spawn(process.execPath,[FIXTURE,...a],o);},...extra};}
test('Kimi v2 exact version, explicit provider/private key, isolated ACP and journal completed end_turn',async()=>withKey(async(dir,keyFile)=>{
 await assert.rejects(runKimi(input(),opts(keyFile,{allowProvider:false})),{code:'kimi_explicit_provider_required'});
 await assert.rejects(runKimi(input(),opts(keyFile,{model:'kimi-*'})),{code:'kimi_explicit_provider_required'});
 await assert.rejects(runKimi(input(),opts(keyFile,{mockBase:'https://example.com'})),{code:'kimi_invalid_mock'});
 fs.chmodSync(keyFile,0o644);await assert.rejects(runKimi(input(),opts(keyFile)),{code:'provider_key_not_private'});fs.chmodSync(keyFile,0o600);
 const paths=[],orig=opts(keyFile).spawnImpl;assert.deepEqual(await runKimi(input(),opts(keyFile,{spawnImpl:(b,a,o)=>{paths.push(o.cwd,o.env.HOME);if(a[0]==='--version')assert(!o.env.HUB_KIMI_PROVIDER_KEY);return orig(b,a,o);}})),{kind:'reply',text:'kimi fixture 3'});assert(paths.every(p=>!fs.existsSync(p)));
}));
test('Kimi ACP success/title is not a terminal receipt: length, unbound/foreign or invalid journal, unexpected calls and exit fail closed',async()=>withKey(async(dir,keyFile)=>{
 const cases={'failed':'provider_terminal_unverified','wrong-prompt':'journal_mismatch','wrong-text':'provider_terminal_unverified','wrong-id':'journal_mismatch','extra-turn':'journal_mismatch','missing-end':'journal_mismatch','no-journal':'session_or_journal_failed','tool':'profile_mismatch','inventory':'journal_mismatch','tool-event':'journal_mismatch','foreign':'invalid_terminal','wrong-nonce':'invalid_terminal','cancelled':'invalid_terminal','unexpected-update':'invalid_terminal','permission':'invalid_terminal','nonzero':'exit_failed'};
 for(const [marker,reason] of Object.entries(cases))await assert.rejects(runKimi(input('['+marker+']'),opts(keyFile)),e=>e.code==='kimi_'+reason||(marker==='unexpected-update'&&e.code==='kimi_exit_failed'),marker);
}));
