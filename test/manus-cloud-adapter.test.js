'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createJobStore}=require('../src/cloud/job-store'),{createManusClient,advanceManus}=require('../src/cloud/manus-v2');
const TOKEN='synthetic-oauth-token',ID='A'.repeat(22),OTHER='B'.repeat(22);
const input=(text='owner fixture')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1}}});
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});}
async function fixture(fn){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-cloud-jobs-')),file=path.join(dir,'jobs.sqlite');let store=createJobStore(file);
 let calls=[],handler;
 const fetchImpl=async(url,opts)=>{
  assert.equal(url.origin,'https://api.manus.ai');assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,'Bearer '+TOKEN);
  assert(!Object.hasOwn(opts.headers,'x-manus-api-key'));
  calls.push({path:url.pathname,query:Object.fromEntries(url.searchParams),method:opts.method,body:opts.body?JSON.parse(opts.body):null});
  return handler(url,opts);
 };
 const client=createManusClient({auth:{kind:'oauth',token:TOKEN},fetchImpl});
 const f={file,calls,setHandler:h=>handler=h,reopen(){store.close();store=createJobStore(file);},advance:(options={})=>advanceManus({store,client,connection:'fixture-hub-account',input:input(),profile:'lite',...options})};
 try{await fn(f);}finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
}
const created=()=>json({ok:true,task_id:ID,share_visibility:'private'});
const detail=(status,bg=false,id=ID)=>json({ok:true,task:{id,status,share_visibility:'private',has_running_background_jobs:bg}});
const messages=(reply='fixture reply',id=ID)=>json({ok:true,task_id:id,messages:[{type:'structured_output_result',structured_output_result:{success:true,value:{reply}}}],has_more:false});
test('real network disabled by default and explicit submit required',async()=>fixture(async f=>{
 assert.throws(()=>createManusClient({auth:{kind:'oauth',token:TOKEN}}),e=>e.code==='real_provider_disabled');
 const result=await f.advance();assert.equal(result.state,'not_started');assert.equal(f.calls.length,0);
}));
test('one create; private sandbox and connector clear; restart through running/waiting/background/extraction to durable result',async()=>fixture(async f=>{
 f.setHandler(()=>created());assert.deepEqual(await f.advance({allowSubmit:true}),{state:'pending',reason:'provider_submitted'});
 const request=f.calls[0];assert.equal(request.path,'/v2/task.create');assert.equal(request.method,'POST');assert.equal(request.body.share_visibility,'private');
 assert.equal(request.body.clear_connectors,true);assert.equal(request.body.interactive_mode,true);assert.deepEqual(request.body.execution_environment,{kind:'sandbox'});
 assert.equal(request.body.structured_output_schema.additionalProperties,false);assert(!JSON.stringify(request.body).includes(TOKEN));
 assert.equal(fs.statSync(f.file).mode&0o777,0o600);
 f.reopen();
 f.setHandler(()=>detail('running'));assert.equal((await f.advance({allowSubmit:true})).state,'pending');
 f.setHandler(()=>detail('waiting'));assert.deepEqual(await f.advance(),{state:'needs_review',reason:'provider_waiting'});
 f.setHandler(()=>detail('stopped',true));assert.equal((await f.advance()).reason,'provider_background_unconfirmed');
 f.setHandler(url=>url.pathname.endsWith('detail')?detail('stopped'):json({ok:true,task_id:ID,messages:[],has_more:false}));
 assert.equal((await f.advance()).reason,'provider_result_not_ready');
 f.setHandler(url=>url.pathname.endsWith('detail')?detail('stopped'):messages());
 assert.deepEqual(await f.advance(),{state:'complete',text:'fixture reply'});
 const n=f.calls.length;f.reopen();assert.deepEqual(await f.advance(),{state:'complete',text:'fixture reply'});assert.equal(f.calls.length,n);
 assert.equal(f.calls.filter(x=>x.method==='POST').length,1);
 assert(!f.calls.some(x=>/confirmAction|sendMessage/.test(x.path)));
}));
test('ambiguous submit loss never resubmits, including concurrent invocation and restart',async()=>fixture(async f=>{
 let started,release;
 const seen=new Promise(r=>started=r),wait=new Promise(r=>release=r);
 f.setHandler(async()=>{started();await wait;throw Error('lost response with private detail');});
 const first=f.advance({allowSubmit:true});await seen;
 assert.deepEqual(await f.advance({allowSubmit:true}),{state:'needs_review',reason:'submission_outcome_unknown'});
 release();assert.deepEqual(await first,{state:'needs_review',reason:'submission_outcome_unknown'});
 f.reopen();assert.deepEqual(await f.advance({allowSubmit:true}),{state:'needs_review',reason:'submission_outcome_unknown'});
 assert.equal(f.calls.length,1);
}));
test('definitive HTTP rejection terminal, malformed success becomes unknown, input mutation rejected',async()=>fixture(async f=>{
 f.setHandler(()=>json({ok:false,error:{message:'sensitive raw error'}},403));
 const r=await f.advance({allowSubmit:true});assert.deepEqual(r,{state:'failed',reason:'provider_auth_or_permission'});
 assert.deepEqual(await f.advance({allowSubmit:true}),r);assert.equal(f.calls.length,1);
 await assert.rejects(f.advance({input:input('tampered'),allowSubmit:true}),e=>e.code==='job_input_changed');
 const input2={...input(),message:{...input().message,id:8,seq:7}};
 f.setHandler(()=>json({ok:true,task_id:'invalid',share_visibility:'private'}));
 assert.equal((await f.advance({input:input2,allowSubmit:true})).reason,'submission_outcome_unknown');
 assert.equal((await f.advance({input:input2,allowSubmit:true})).state,'needs_review');assert.equal(f.calls.length,2);
}));
test('mismatched task and provider key echo cannot produce a reply',async()=>fixture(async f=>{
 f.setHandler(()=>created());await f.advance({allowSubmit:true});
 f.setHandler(()=>detail('stopped',false,OTHER));assert.deepEqual(await f.advance(),{state:'needs_review',reason:'provider_task_mismatch'});
 f.setHandler(url=>url.pathname.endsWith('detail')?detail('stopped'):messages(TOKEN));
 assert.deepEqual(await f.advance(),{state:'failed',reason:'provider_output_invalid'});
}));
test('structured result on a later page is accepted; changing provider state after extraction is not complete',async()=>fixture(async f=>{
 f.setHandler(()=>created());await f.advance({allowSubmit:true});
 let detailCount=0;
 f.setHandler(url=>{
  if(url.pathname.endsWith('detail'))return detail(++detailCount===1?'stopped':'running');
  if(url.searchParams.get('cursor')==='page2')return messages();
  return json({ok:true,task_id:ID,messages:[],has_more:true,next_cursor:'page2'});
 });
 assert.deepEqual(await f.advance(),{state:'pending',reason:'provider_state_changed'});
 assert(f.calls.some(x=>x.query.cursor==='page2'));
 f.setHandler(url=>url.pathname.endsWith('detail')?detail('stopped'):messages());assert.equal((await f.advance()).state,'complete');
}));
test('newer user message on earlier page blocks stale extraction and repeated cursor fails closed',async()=>fixture(async f=>{
 f.setHandler(()=>created());await f.advance({allowSubmit:true});
 f.setHandler(url=>{
  if(url.pathname.endsWith('detail'))return detail('stopped');
  if(url.searchParams.get('cursor')==='next')return messages();
  return json({ok:true,task_id:ID,messages:[{type:'user_message'}],has_more:true,next_cursor:'next'});
 });
 assert.deepEqual(await f.advance(),{state:'needs_review',reason:'provider_task_changed'});
 f.setHandler(url=>url.pathname.endsWith('detail')?detail('stopped'):json({ok:true,task_id:ID,messages:[],has_more:true,next_cursor:'same'}));
 assert.deepEqual(await f.advance(),{state:'needs_review',reason:'provider_pagination_invalid'});
}));
