'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTemboClient,makeTemboHandler,parse}=require('../src/cloud/tembo-v1'),{createJobStore,jobIdentity}=require('../src/cloud/job-store');
const {fakeTembo,TOKEN,PROJECT,OWNER,AGENT,REASON}=require('./fixtures/fake-tembo-v1');
const INPUT={agent_id:1,message:{id:2,room_id:3,seq:4,addressed_to_me:true,text:'fixture task',author:{type:'human',id:5}}};
async function fixture(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-tembo-')),file=path.join(dir,'jobs.sqlite');let store=createJobStore(file),phase='running',data,key,now=1000,creates=0;
 try{
  const fetchImpl=fakeTembo({getPhase:()=>phase,getData:()=>data,saveData:d=>{data=d},onCreate:b=>{creates++;const r=store.get(key);assert.equal(r.state,'submitting');const d=JSON.parse(r.task_id);assert.equal(d.id,b.id);assert(!r.task_id.includes(INPUT.message.text));}});
  const cfg={token:TOKEN,projectId:PROJECT,ownerUserId:OWNER,agent:AGENT,reasoningLevel:REASON,fetchImpl,now:()=>now},client=createTemboClient(cfg);key=jobIdentity('tembo-v1','fixture-hub',INPUT,client.profile).key;
  const step=allowSubmit=>makeTemboHandler({store,client,connection:'fixture-hub',allowSubmit})(INPUT);
  await fn({cfg,key,step,store:()=>store,creates:()=>creates,phase:p=>{phase=p},now:n=>{now=n},restart(){store.close();store=createJobStore(file);}});
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
}
test('Tembo explicit isolated owner project/model preflight before any submit',async()=>{
 await fixture(async f=>{assert.throws(()=>createTemboClient({...f.cfg,fetchImpl:fetch}),{code:'real_provider_disabled'});assert.throws(()=>createTemboClient({...f.cfg,agent:'codex:*'}),{code:'explicit_provider_profile_required'});assert.throws(()=>parse(['--project-id',PROJECT]),{code:'real_provider_disabled'});assert.equal((await f.step(false)).reason,'submission_not_authorized');assert.equal(f.creates(),0);});
 for(const phase of ['wrong-owner','project-repo','setup','host','snapshot','project-shared','env','fuzzy'])await fixture(async f=>{f.phase(phase);assert.equal((await f.step(true)).kind,'needs_review');assert.equal(f.creates(),0,phase);});
});
test('Tembo wait outcome and correlated complete visible reply; timeout/input/stale remain pending',async()=>fixture(async f=>{
 f.phase('null-queue');assert.deepEqual(await f.step(true),{kind:'defer',reason:'provider_submitted'});f.restart();
 for(const phase of ['running','timed-out','not-found','partial','not-ready','stale','changing']){f.phase(phase);assert.equal((await f.step(false)).kind,'defer',phase);}
 f.phase('waiting');assert.deepEqual(await f.step(false),{kind:'needs_review',reason:'provider_waiting'});
 f.phase('ready');assert.deepEqual(await f.step(false),{kind:'reply',text:'tembo fixture final'});f.restart();assert.deepEqual(await f.step(true),{kind:'reply',text:'tembo fixture final'});assert.equal(f.creates(),1);
}));
test('Tembo response loss / conflict retains caller UUID and never submits again',async()=>{for(const phase of ['lose','conflict'])await fixture(async f=>{
 f.phase(phase);assert.deepEqual(await f.step(true),{kind:'needs_review',reason:'submission_outcome_unknown'});const row=f.store().get(f.key);assert.equal(row.state,'unknown');assert.match(JSON.parse(row.task_id).id,/^[a-f0-9-]{36}$/);f.restart();f.phase('ready');assert.equal((await f.step(true)).kind,'needs_review');assert.equal(f.creates(),1);assert.equal(f.store().get(f.key).task_id,row.task_id);
});});
test('Tembo wrong session/project/model/prompt, shares, diff/PR, extra message and malformed result fail closed',async()=>fixture(async f=>{
 await f.step(true);for(const phase of ['wrong-owner','project-changed','wrong-agent','wrong-project','wrong-prompt','shared','repo','artifact','extra-queued','grant','diff','foreign-wait','foreign-user','foreign-message','wrong-user','wrong-parent','wrong-nonce','echo','paged']){f.phase(phase);assert.equal((await f.step(false)).kind,'needs_review',phase);}
 f.phase('ready');assert.deepEqual(await f.step(false),{kind:'reply',text:'tembo fixture final'});
}));
test('Tembo failures and expired results do not become business replies',async()=>{
 for(const phase of ['failed','cancelled'])await fixture(async f=>{await f.step(true);f.phase(phase);assert.equal((await f.step(false)).reason,'provider_task_failed');f.phase('ready');assert.equal((await f.step(false)).kind,'needs_review');});
 await fixture(async f=>{await f.step(true);f.now(31*60*1000);f.phase('ready');assert.equal((await f.step(false)).reason,'provider_deadline_exceeded');});
});
