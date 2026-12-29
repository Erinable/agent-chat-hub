'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {runAppServer,parse,VERSION}=require('../src/adapters/codex-app-server');
const input=text=>({agent_id:1,message:{id:2,room_id:3,seq:4,addressed_to_me:true,text,author:{type:'human',id:5}}});
async function fixture(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-app-server-fixture-')),bin=path.join(dir,'codex'),home=path.join(dir,'auth');fs.mkdirSync(home,{mode:0o700});fs.writeFileSync(bin,'#!'+process.execPath+'\n'+fs.readFileSync(path.join(__dirname,'fixtures','fake-codex-app-server.js'),'utf8'),{mode:0o700});try{await fn({bin,home,dir});}finally{fs.rmSync(dir,{recursive:true,force:true});}}
const run=(f,text,overrides={})=>runAppServer(input(text),{allowProvider:true,codexHome:f.home,modelId:'fixture-model',binary:f.bin,timeoutMs:3000,...overrides});
test('pinned app-server fixture uses initialized, ephemeral read-only fresh thread, no jsonrpc member, and accepts unique matching structured final',async()=>fixture(async f=>{
 assert.equal(VERSION,'0.172.0-alpha.2');assert.deepEqual(await run(f,'hello'),{kind:'reply',text:'app-server fixture final'});assert.deepEqual(await run(f,'[notloaded] hello'),{kind:'reply',text:'app-server fixture final'});
}));
test('app-server rejects failed/interrupted, unknown phase, duplicate final, different thread, malformed JSON and mismatched terminal snapshot',async()=>fixture(async f=>{
 for(const p of ['failed','interrupted','unknown-phase','ambiguous','bad-json','foreign-only','mismatch','wrong-wire'])await assert.rejects(run(f,`[${p}] fixture`),e=>/^app_server_/.test(e.code),p);
}));
test('app-server never grants permissions and rejects tool or late same-write requests after terminal',async()=>fixture(async f=>{
 for(const p of ['approval','tool','late-approval','late-final'])await assert.rejects(run(f,`[${p}] fixture`),e=>/^app_server_/.test(e.code),p);
}));
test('app-server opt-in and private home required, mismatched thread version/policy and timeout fail closed',async()=>fixture(async f=>{
 assert.throws(()=>parse([]),{code:'app_server_provider_disabled'});assert.throws(()=>parse(['--allow-provider','--codex-home','/tmp','--model','fixture']),{code:'app_server_private_home_required'});
 await assert.rejects(run(f,'hello',{allowProvider:false}),{code:'app_server_provider_disabled'});for(const modelId of ['wrong-version','wrong-policy'])await assert.rejects(run(f,'hello',{modelId}),{code:'app_server_thread_policy_mismatch'});
 await assert.rejects(run(f,'[timeout]',{timeoutMs:400}),{code:'app_server_timeout'});
}));
