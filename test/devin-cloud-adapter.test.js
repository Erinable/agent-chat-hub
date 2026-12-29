'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createJobStore}=require('../src/cloud/job-store'),{createDevinClient,advanceDevin}=require('../src/cloud/devin-v3');
const TOKEN='synthetic-devin-token',ORG='org-fixture',ID='devin-fixture',BASE='/v3/organizations/'+ORG+'/sessions';
const input={agent_id:2,message:{id:4,room_id:1,seq:3,text:'fixture',addressed_to_me:true,author:{type:'human',id:1}}};
const json=(data,status=200)=>new Response(JSON.stringify(data),{status});
async function fixture(fn){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-devin-')),file=path.join(dir,'jobs.sqlite');let store=createJobStore(file),handler;
 const calls=[];
 const fetchImpl=async(url,opts)=>{
  assert.equal(url.origin,'https://api.devin.ai');assert.equal(opts.headers.authorization,'Bearer '+TOKEN);assert.equal(opts.redirect,'error');
  calls.push({path:url.pathname,method:opts.method,body:opts.body?JSON.parse(opts.body):null});return handler(url,opts);
 };
 const client=createDevinClient({organization:ORG,token:TOKEN,fetchImpl});
 const f={calls,setHandler:h=>handler=h,reopen(){store.close();store=createJobStore(file);},advance:(overrides={})=>advanceDevin({store,client,connection:'fixture-hub-org',input,mode:'lite',maxAcu:1,platform:'linux',...overrides})};
 try{await fn(f);}finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
}
const data=(status,detail,extra={})=>json({session_id:ID,org_id:ORG,status,status_detail:detail,structured_output:null,pull_requests:[],...extra});
test('requires explicit org/profile/budget, real network disabled, no submit without approval',async()=>fixture(async f=>{
 assert.throws(()=>createDevinClient({organization:ORG,token:TOKEN}),e=>e.code==='real_provider_disabled');
 await assert.rejects(f.advance({maxAcu:0,allowSubmit:true}),e=>e.code==='explicit_provider_profile_required');
 assert.deepEqual(await f.advance(),{state:'not_started',reason:'submission_not_authorized'});assert.equal(f.calls.length,0);
}));
test('one organization session create, restrictive request, restart and only explicit finished output',async()=>fixture(async f=>{
 f.setHandler(()=>data('new',null));assert.equal((await f.advance({allowSubmit:true})).state,'pending');
 const req=f.calls[0];assert.equal(req.path,BASE);assert.equal(req.method,'POST');assert.equal(req.body.max_acu_limit,1);
 assert.equal(req.body.bypass_approval,false);assert.deepEqual(req.body.repos,[]);assert.deepEqual(req.body.secret_ids,[]);assert.equal(req.body.memory_enabled,false);
 assert.equal(req.body.structured_output_required,true);
 f.reopen();f.setHandler(()=>data('running','working'));assert.equal((await f.advance({allowSubmit:true})).state,'pending');
 f.setHandler(()=>data('running','waiting_for_approval'));assert.equal((await f.advance()).reason,'provider_waiting');
 f.setHandler(()=>data('suspended','out_of_credits'));assert.equal((await f.advance()).reason,'provider_suspended');
 f.setHandler(()=>data('exit',null,{structured_output:{reply:'unsafe partial'}}));assert.equal((await f.advance()).state,'needs_review');
 f.setHandler(()=>data('running','finished'));assert.equal((await f.advance()).reason,'provider_result_not_ready');
 f.setHandler(()=>data('running','finished',{structured_output:{reply:'fixture complete'}}));
 assert.deepEqual(await f.advance(),{state:'complete',text:'fixture complete'});
 const n=f.calls.length;f.reopen();assert.equal((await f.advance()).text,'fixture complete');assert.equal(f.calls.length,n);
 assert.equal(f.calls.filter(x=>x.method==='POST').length,1);
}));
test('ambiguous loss and 409 never automatically recreate a remote session',async()=>fixture(async f=>{
 f.setHandler(()=>{throw Error('private raw timeout');});
 assert.equal((await f.advance({allowSubmit:true})).reason,'submission_outcome_unknown');
 f.reopen();assert.equal((await f.advance({allowSubmit:true})).reason,'submission_outcome_unknown');assert.equal(f.calls.length,1);
 const input2={...input,message:{...input.message,id:5,seq:4}};
 f.setHandler(()=>json({detail:'raw'},409));assert.equal((await f.advance({input:input2,allowSubmit:true})).reason,'submission_outcome_unknown');
 assert.equal((await f.advance({input:input2,allowSubmit:true})).state,'needs_review');assert.equal(f.calls.length,2);
}));
test('foreign org/session, unexpected child/PR, echoed provider key do not reply',async()=>fixture(async f=>{
 f.setHandler(()=>data('new',null));await f.advance({allowSubmit:true});
 f.setHandler(()=>data('running','finished',{org_id:'org-foreign',structured_output:{reply:'foreign'}}));assert.equal((await f.advance()).reason,'provider_task_mismatch');
 f.setHandler(()=>data('running','finished',{child_session_ids:['devin-child'],structured_output:{reply:'partial'}}));assert.equal((await f.advance()).reason,'provider_unexpected_side_effect');
 f.setHandler(()=>data('running','finished',{pull_requests:[{pr_url:'https://example.invalid'}],structured_output:{reply:'changed'}}));assert.equal((await f.advance()).reason,'provider_unexpected_side_effect');
 f.setHandler(()=>data('running','finished',{structured_output:{reply:TOKEN}}));assert.equal((await f.advance()).reason,'provider_output_invalid');
}));
