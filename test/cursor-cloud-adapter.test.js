'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createCursorClient,advanceCursor}=require('../src/cloud/cursor-v1'),{createJobStore,jobIdentity}=require('../src/cloud/job-store');
const {parse}=require('../src/cloud/checkin-handler');
const TOKEN='fixture-cursor-token',RUN='run-00000000-0000-0000-0000-000000000001',DATE='2026-12-29T01:00:00Z',MODEL='fixture-model';
const INPUT={agent_id:1,message:{id:2,room_id:3,seq:4,addressed_to_me:true,text:'fixture task',author:{type:'human',id:5}}};
const key=jobIdentity('cursor-v1','fixture-hub',INPUT,{model:MODEL}).key;
function fake(get){let id,phase='ready',now=1000,creates=0,reads=0;
 const json=(x,status=200)=>new Response(JSON.stringify(x),{status});
 const a=()=>({id,latestRunId:phase==='foreign-run'?'run-00000000-0000-0000-0000-000000000002':RUN,status:phase==='archived'?'ARCHIVED':'ACTIVE',env:{type:phase==='pool'?'pool':'cloud'},repos:phase==='repo'?[{url:'https://example.test/repo'}]:[],workOnCurrentBranch:false,autoCreatePR:false,createdAt:DATE,updatedAt:DATE});
 const r=(status='FINISHED')=>({id:RUN,agentId:phase==='foreign-agent'?'bc-00000000-0000-0000-0000-000000000099':id,status,createdAt:DATE,updatedAt:DATE,result:JSON.stringify({reply:phase==='secret'?TOKEN:'fixture final'}),...(phase==='branch'?{git:{branches:[{repoUrl:'example.test/repo',branch:'unexpected'}]}}:{})});
 const fetchImpl=async(url,opts)=>{assert.equal(url.origin,'https://api.cursor.com');assert.equal(opts.headers.authorization,'Bearer '+TOKEN);assert.equal(opts.redirect,'error');
  if(opts.method==='POST'){
   creates++;const body=JSON.parse(opts.body);id=body.agentId;assert.match(id,/^bc-[a-f0-9-]{36}$/);assert.equal(get().get(key).task_id,id);assert.equal(get().get(key).state,'submitting');assert.deepEqual(body.repos,[]);assert.equal(body.env,undefined);assert.deepEqual(body.model,{id:MODEL});assert.equal(body.autoCreatePR,false);assert.equal(body.workOnCurrentBranch,false);assert.deepEqual(body.mcpServers,[]);assert.deepEqual(body.customSubagents,[]);assert.equal(body.mode,'plan');assert(!body.prompt.text.includes(TOKEN));
   if(phase==='loss')throw Error('synthetic loss');if(phase==='conflict')return json({},409);if(phase==='wrong-status')return json({agent:a(),run:r('CREATING')},200);
   return json({agent:a(),run:r('CREATING')},201);
  }
  reads++;if(phase==='not-found')return json({},404);
  assert([`/v1/agents/${id}`,`/v1/agents/${id}/runs/${RUN}`].includes(url.pathname));
  if(!url.pathname.includes('/runs/'))return json(a());
  let data=r({running:'RUNNING',background:'WAITING_FOR_BACKGROUND_WORK',cancelled:'CANCELLED',expired:'EXPIRED',error:'ERROR',unknown:'NEEDS_ACTION'}[phase]??'FINISHED');
  if(phase==='partial')delete data.result;if(phase==='bad-output')data.result='not JSON';return json(data);
 };
 return {client:createCursorClient({token:TOKEN,fetchImpl,now:()=>now}),phase:p=>{phase=p},now:n=>{now=n},creates:()=>creates,reads:()=>reads,id:()=>id};
}
async function withStore(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-cursor-fixture-')),file=path.join(dir,'jobs.db');let s=createJobStore(file);try{await fn(()=>s,()=>{s.close();s=createJobStore(file);});}finally{s.close();fs.rmSync(dir,{recursive:true,force:true});}}
const step=(f,get,allowSubmit=true,model=MODEL)=>advanceCursor({client:f.client,store:get(),connection:'fixture-hub',input:INPUT,allowSubmit,model});
test('Cursor v1 is opt-in and client ID is persisted before outbound create',async()=>withStore(async(get,restart)=>{
 assert.throws(()=>createCursorClient({token:TOKEN}),{code:'real_provider_disabled'});
 const cli=['--provider','cursor','--connection','fixture','--jobs','/tmp/jobs','--auth-file','/tmp/auth','--model',MODEL];
 assert.throws(()=>parse(cli),{code:'real_provider_disabled'});assert.equal(parse([...cli,'--allow-network']).allowSubmit,undefined);assert.throws(()=>parse([...cli,'--allow-network','--environment-id','env']),{code:'invalid_cloud_configuration'});
 const f=fake(get);
 assert.equal((await step(f,get,false)).state,'not_started');assert.equal(f.creates(),0);await step(f,get);const id=f.id();assert.equal(JSON.parse(get().get(key).task_id).agentId,id);restart();
 for(const p of ['not-found','running','background','partial']){f.phase(p);assert.equal((await step(f,get)).state,'pending',p);}f.phase('ready');assert.deepEqual(await step(f,get),{state:'complete',text:'fixture final'});restart();assert.deepEqual(await step(f,get),{state:'complete',text:'fixture final'});assert.equal(f.creates(),1);
}));
test('Cursor response loss, id conflict and wrong create status retain reconcile ID but never resubmit or fetch arbitrary conflict',async()=>{
 for(const p of ['loss','conflict','wrong-status'])await withStore(async(get,restart)=>{const f=fake(get);f.phase(p);assert.deepEqual(await step(f,get),{state:'needs_review',reason:'submission_outcome_unknown'});assert.equal(get().get(key).task_id,f.id());restart();f.phase('ready');assert.equal((await step(f,get)).state,'needs_review');assert.equal(f.creates(),1);assert.equal(f.reads(),0);});
});
test('Cursor checks exact no-repo agent, original run, final shape and branch effects',async()=>withStore(async(get)=>{
 const f=fake(get);await step(f,get);for(const p of ['foreign-run','foreign-agent','archived','pool','repo','branch','unknown','bad-output','secret']){f.phase(p);assert.equal((await step(f,get)).state,'needs_review',p);}f.phase('ready');assert.deepEqual(await step(f,get),{state:'complete',text:'fixture final'});
}));
test('Cursor terminal non-success cannot produce a business reply and expired checks require review',async()=>{
 for(const p of ['cancelled','expired','error'])await withStore(async(get)=>{const f=fake(get);await step(f,get);f.phase(p);assert.equal((await step(f,get)).state,'failed');f.phase('ready');assert.equal((await step(f,get)).state,'failed');});
 await withStore(async(get)=>{const f=fake(get);await step(f,get);await assert.rejects(step(f,get,true,'other'),{code:'job_input_changed'});f.now(31*60*1000);assert.deepEqual(await step(f,get),{state:'needs_review',reason:'provider_deadline_exceeded'});assert.equal(f.creates(),1);});
});
