'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createPaseoAdapter,makePaseoHandler,parse}=require('../src/adapters/paseo-sdk'),{createJobStore,jobIdentity}=require('../src/cloud/job-store');
const {fakePaseo,PASSWORD,SERVER,MODEL,URL}=require('./fixtures/fake-paseo-sdk');
const INPUT={agent_id:1,message:{id:2,room_id:3,seq:4,addressed_to_me:true,text:'fixture task',author:{type:'human',id:5}}};
async function fixture(fn){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-paseo-fixture-')),file=path.join(dir,'jobs.sqlite');
 let store=createJobStore(file),phase='running',data,creates=0,closes=0,now=1000;
 try{
  const cfg={url:URL,password:PASSWORD,serverId:SERVER,root:dir,model:MODEL,allowDaemon:true,now:()=>now};
  let client,key;
  const createClient=fakePaseo({getPhase:()=>phase,getData:()=>data,saveData:d=>{data=d},onCreate:d=>{creates++;const row=store.get(key);assert.equal(row.state,'submitting');const persisted=JSON.parse(row.task_id);assert.equal(persisted.agentId,d.agentId);assert.equal(persisted.messageId,d.clientMessageId);assert.equal(persisted.nonce,d.idempotencyKey);assert(!row.task_id.includes(INPUT.message.text));},onClose:()=>closes++});
  client=createPaseoAdapter({...cfg,createClient});key=jobIdentity('paseo-sdk','fixture-hub',INPUT,client.profile).key;
  const step=allowSubmit=>makePaseoHandler({store,client,connection:'fixture-hub',allowSubmit})(INPUT);
  await fn({cfg,createClient,client,key,step,store:()=>store,phase:p=>{phase=p},now:t=>{now=t},creates:()=>creates,closes:()=>closes,restart(){store.close();store=createJobStore(file);}});
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
}
test('Paseo requires explicit local daemon and private workspace; exact model and safe controls before create',async()=>{
 await fixture(async f=>{
  assert.throws(()=>createPaseoAdapter({...f.cfg,createClient:f.createClient,allowDaemon:false}),{code:'explicit_provider_profile_required'});
  for(const url of ['ws://localhost:6767/ws','wss://127.0.0.1:6767/ws','ws://127.0.0.1:6767/ws?x=1','ws://127.0.0.1:6767/ws#fragment','ws://127.0.0.1:6767/other','ws://2130706433:6767/ws'])assert.throws(()=>createPaseoAdapter({...f.cfg,createClient:f.createClient,url}),{code:'local_daemon_required'});
  assert.throws(()=>parse(['--daemon-url',URL]),{code:'real_provider_disabled'});
  assert.equal((await f.step(false)).reason,'submission_not_authorized');assert.equal(f.creates(),0);assert.equal(f.closes(),0);
  fs.chmodSync(f.cfg.root,0o755);assert.throws(()=>createPaseoAdapter({...f.cfg,createClient:f.createClient}),{code:'private_workspace_required'});fs.chmodSync(f.cfg.root,0o700);
 });
 for(const phase of ['wrong-host','fuzzy','unsafe-preflight'])await fixture(async f=>{f.phase(phase);assert.equal((await f.step(true)).kind,'needs_review');assert.equal(f.creates(),0);assert.equal(f.closes(),1);});
});
test('Paseo creates exactly one fresh agent, defers unsettled states, and original prompt/turn becomes durable reply',async()=>fixture(async f=>{
 assert.deepEqual(await f.step(true),{kind:'defer',reason:'provider_submitted'});f.restart();
 for(const phase of ['running','not-found','background','queued','unsettled','timeout','partial','changing']){f.phase(phase);assert.equal((await f.step(false)).kind,'defer',phase);}
 for(const phase of ['waiting','permission-result']){f.phase(phase);assert.deepEqual(await f.step(false),{kind:'needs_review',reason:'provider_waiting'});}
 f.phase('ready');assert.deepEqual(await f.step(false),{kind:'reply',text:'paseo fixture final'});f.restart();
 assert.deepEqual(await f.step(true),{kind:'reply',text:'paseo fixture final'});assert.equal(f.creates(),1);
}));
test('Paseo response loss persists caller IDs and never issues another create',async()=>fixture(async f=>{
 f.phase('lose');assert.deepEqual(await f.step(true),{kind:'needs_review',reason:'submission_outcome_unknown'});const original=f.store().get(f.key);assert.equal(original.state,'unknown');assert.match(JSON.parse(original.task_id).agentId,/^[a-f0-9-]{36}$/);
 f.restart();f.phase('ready');assert.deepEqual(await f.step(true),{kind:'needs_review',reason:'submission_outcome_unknown'});assert.equal(f.creates(),1);assert.equal(f.closes(),1);assert.equal(f.store().get(f.key).task_id,original.task_id);
}));
test('Paseo rejects foreign/changed settings, tools, truncated or rewound history and uncorrelated reply',async()=>fixture(async f=>{
 await f.step(true);for(const phase of ['wrong-agent','wrong-model','wrong-cwd','wrong-label','unsafe-options','archived','wrong-host','queue-item','wrong-prompt','wrong-message-id','wrong-turn','wrong-nonce','echo','tool','foreign-user','duplicate-answer','side-effect','gap','paged','rewind']){f.phase(phase);assert.equal((await f.step(false)).kind,'needs_review',phase);}
 f.phase('ready');assert.deepEqual(await f.step(false),{kind:'reply',text:'paseo fixture final'});
}));
test('Paseo deadline or error never returns business reply',async()=>{
 await fixture(async f=>{await f.step(true);f.phase('failed');assert.equal((await f.step(false)).reason,'provider_task_failed');f.phase('ready');assert.equal((await f.step(false)).kind,'needs_review');});
 await fixture(async f=>{await f.step(true);f.now(31*60*1000);assert.equal((await f.step(false)).reason,'provider_deadline_exceeded');});
});
