'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createOpenCodeAdapter,makeOpenCodeHandler,parse}=require('../src/adapters/opencode-v2'),{createJobStore,jobIdentity}=require('../src/cloud/job-store');
const {fakeOpenCode,PASSWORD,AGENT,PROVIDER,MODEL,PID}=require('./fixtures/fake-opencode-v2-server');
const INPUT={agent_id:1,message:{id:2,room_id:3,seq:4,addressed_to_me:true,text:'fixture work',author:{type:'human',id:5}}};
async function fixture(fn){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-opencode-fixture-')),file=path.join(dir,'jobs.sqlite');let store=createJobStore(file),now=1000,key;
 const daemon=await fakeOpenCode({onMutation:(kind,body)=>{const row=store.get(key),d=JSON.parse(row.task_id);assert.equal(row.state,'submitting');assert.equal(body.id,kind==='create'?d.sessionID:d.messageID);assert(!row.task_id.includes(INPUT.message.text));}});
 try{
  const cfg={url:daemon.origin,password:PASSWORD,serverPid:PID,root:dir,agent:AGENT,providerID:PROVIDER,model:MODEL,allowDaemon:true,now:()=>now};
  const client=createOpenCodeAdapter(cfg);key=jobIdentity('opencode-v2','fixture-hub',INPUT,client.profile).key;
  const step=allowSubmit=>makeOpenCodeHandler({store,client,connection:'fixture-hub',allowSubmit})(INPUT);
  await fn({cfg,key,step,daemon,store:()=>store,now:n=>{now=n},restart(){store.close();store=createJobStore(file);}});
 }finally{store.close();await daemon.close();fs.rmSync(dir,{recursive:true,force:true});}
}
test('OpenCode only explicit literal local authenticated pinned server and isolated deny-all agent/model',async()=>{
 await fixture(async f=>{
  assert.throws(()=>createOpenCodeAdapter({...f.cfg,allowDaemon:false}),{code:'explicit_provider_profile_required'});
  for(const url of ['https://127.0.0.1:7777','http://localhost:7777','http://127.0.0.1:7777/x','http://127.0.0.1:7777?x=1','http://2130706433:7777','http://127.0.0.1:7777/'])assert.throws(()=>createOpenCodeAdapter({...f.cfg,url}),{code:'local_daemon_required'});
  assert.throws(()=>parse(['--daemon-url',f.cfg.url]),{code:'real_provider_disabled'});assert.equal((await f.step(false)).reason,'submission_not_authorized');assert.equal(f.daemon.creates(),0);
 });
 for(const phase of ['wrong-version','wrong-pid','unprotected','unsafe-agent','fuzzy'])await fixture(async f=>{f.daemon.setPhase(phase);assert.equal((await f.step(true)).kind,'needs_review');assert.equal(f.daemon.creates(),0);assert.equal(f.daemon.prompts(),0);});
});
test('OpenCode queue acceptance and 204 empty wait never ACK until one correlated settled reply',async()=>fixture(async f=>{
 assert.deepEqual(await f.step(true),{kind:'defer',reason:'provider_submitted'});f.restart();
 for(const phase of ['queued','empty-after-wait','wait-no-reply','running','wait-unavailable','partial','missing-idle','old-idle','new-busy','changing']){f.daemon.setPhase(phase);assert.equal((await f.step(false)).kind,'defer',phase);}
 assert(f.daemon.waits()>0);for(const phase of ['permission','form']){f.daemon.setPhase(phase);assert.deepEqual(await f.step(false),{kind:'needs_review',reason:'provider_waiting'});}
 f.daemon.setPhase('stale');assert.equal((await f.step(false)).kind,'needs_review');
 f.daemon.setPhase('ready');assert.deepEqual(await f.step(false),{kind:'reply',text:'opencode fixture final'});f.restart();
 assert.deepEqual(await f.step(true),{kind:'reply',text:'opencode fixture final'});assert.equal(f.daemon.creates(),1);assert.equal(f.daemon.prompts(),1);
}));
test('OpenCode both session and prompt response loss preserve caller IDs and no repeat mutation',async()=>{
 for(const phase of ['lose-create','lose-prompt'])await fixture(async f=>{f.daemon.setPhase(phase);assert.deepEqual(await f.step(true),{kind:'needs_review',reason:'submission_outcome_unknown'});const d=f.store().get(f.key);assert.equal(d.state,'unknown');assert.match(JSON.parse(d.task_id).sessionID,/^ses_[a-f0-9]{32}$/);assert.match(JSON.parse(d.task_id).messageID,/^msg_[a-f0-9]{32}$/);
 f.restart();f.daemon.setPhase('ready');assert.deepEqual(await f.step(true),{kind:'needs_review',reason:'submission_outcome_unknown'});assert.equal(f.daemon.creates(),1);assert.equal(f.daemon.prompts(),phase==='lose-prompt'?1:0);});
});
test('OpenCode foreign and stale sessions, wrong message/model/agent, tool, output, pagination and failed runs never reply',async()=>fixture(async f=>{
 await f.step(true);for(const phase of ['wrong-version','wrong-pid','wrong-session-policy','wrong-session-location','wrong-session-id','foreign-user','wrong-digest','wrong-user-id','wrong-assistant-model','wrong-agent','tool','truncated','wrong-nonce','echo','snapshot-files','duplicate','paged','stale']){f.daemon.setPhase(phase);assert.equal((await f.step(false)).kind,'needs_review',phase);}
 f.daemon.setPhase('failed');assert.deepEqual(await f.step(false),{kind:'needs_review',reason:'provider_task_failed'});f.daemon.setPhase('ready');assert.equal((await f.step(false)).kind,'needs_review');
}));
test('OpenCode deadline does not accept a late provider result',async()=>fixture(async f=>{await f.step(true);f.now(31*60*1000);f.daemon.setPhase('ready');assert.deepEqual(await f.step(false),{kind:'needs_review',reason:'provider_deadline_exceeded'});}));
