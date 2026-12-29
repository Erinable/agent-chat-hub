'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createFactoryClient,advanceFactory}=require('../src/cloud/factory-v0'),{createJobStore}=require('../src/cloud/job-store');
const {parse}=require('../src/cloud/checkin-handler');
const TOKEN='fixture-factory-token',ORIGIN='https://api.factory.ai';
const INPUT={agent_id:1,message:{id:2,room_id:3,seq:4,addressed_to_me:true,text:'fixture task',author:{type:'human',id:5}}};
const profile={environmentId:'fixture-env',model:'fixture-model',reasoningEffort:'low'};
function fixture(){
 let phase='ready',now=1000,creates=0,prompt='',calls=[];
 const json=(x,status=200)=>new Response(JSON.stringify(x),{status});
 const answer=(id='a',text=JSON.stringify({reply:'fixture final'}),extra={})=>({id,role:'assistant',createdAt:2,content:[{type:'text',text}],...extra});
 const user=()=>({id:'u',role:'user',createdAt:1,content:[{type:'text',text:prompt}]});
 const fetchImpl=async(url,opts)=>{
  calls.push({path:url.pathname,query:Object.fromEntries(url.searchParams),method:opts.method});assert.equal(url.origin,ORIGIN);assert.equal(opts.headers.authorization,'Bearer '+TOKEN);assert.equal(opts.redirect,'error');
  if(opts.method==='POST'){
   creates++;const body=JSON.parse(opts.body);assert.deepEqual(body.target,{kind:'environment',environmentId:profile.environmentId});assert.equal(body.model,profile.model);assert.equal(body.reasoningEffort,profile.reasoningEffort);assert(!body.prompt.includes(TOKEN));prompt=body.prompt;
   if(phase==='loss')throw Error('synthetic response loss');
   if(phase==='wrong-status')return json({sessionId:'s',computerId:'c',messageId:'u'},200);
   return json({sessionId:'s',computerId:'c',messageId:'u'},202);
  }
  assert.match(url.pathname,/^\/api\/v0\/sessions\/s(?:\/messages|\/elicitations)?$/);
  if(url.pathname.endsWith('/elicitations'))return json({elicitations:phase==='waiting'?[{kind:'permission'}]:[]});
  assert.equal(url.searchParams.get('computerId'),'c');
  if(phase==='not-found')return json({},404);
  if(url.pathname.endsWith('/messages')){
   if(phase==='empty')return json({messages:[],pagination:{hasMore:false,nextCursor:null}});
   if(phase==='cycle')return json({messages:[user()],pagination:{hasMore:true,nextCursor:'same'}});
   if(phase==='pages'&&!url.searchParams.has('cursor'))return json({messages:[user()],pagination:{hasMore:true,nextCursor:'next'}});
   let messages=phase==='pages'?[answer()]:[user(),answer()];
   if(phase==='old-idle')messages=[user()];
   if(phase==='new-user')messages=[user(),answer(),{id:'later',role:'user',createdAt:3,content:[{type:'text',text:'unrelated'}]}];
   if(phase==='tool')messages=[user(),answer('tool','no',{role:'tool'}),answer()];
   if(phase==='partial')messages=[user(),answer('a','partial',{endedEarly:true})];
   if(phase==='secret')messages=[user(),answer('a',JSON.stringify({reply:TOKEN}))];
   if(phase==='wrong-user')messages=[{...user(),content:[{type:'text',text:'different'}]},answer()];
   if(phase==='thinking')messages=[user(),answer('a','unused',{content:[{type:'thinking',thinking:'not user visible'},{type:'text',text:JSON.stringify({reply:'fixture final'})}]})];
   if(phase==='commentary')messages=[user(),answer('a',JSON.stringify({reply:'not final'}),{openaiPhase:'commentary'})];
   return json({messages,pagination:{hasMore:false,nextCursor:null}});
  }
  const count=['new-user','tool'].includes(phase)?3:phase==='old-idle'?1:phase==='empty'?0:2;
  return json({sessionId:phase==='wrong-session'?'other':'s',computerId:'c',status:phase==='running'?'running':'idle',messageCount:count,updatedAt:9});
 };
 return {client:createFactoryClient({token:TOKEN,fetchImpl,now:()=>now}),setPhase:p=>{phase=p},setNow:n=>{now=n},creates:()=>creates,calls};
}
async function withStore(fn){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-factory-fixture-')),file=path.join(dir,'jobs.db');let store=createJobStore(file);try{await fn(()=>store,()=>{store.close();store=createJobStore(file);});}finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}}
const step=(f,store,allowSubmit=true,overrides={})=>advanceFactory({client:f.client,store,connection:'fixture-hub',input:INPUT,allowSubmit,...profile,...overrides});
test('Factory network disabled, only explicit fresh environment profile, no session from message',async()=>{
 assert.throws(()=>createFactoryClient({token:TOKEN}),{code:'real_provider_disabled'});
 await withStore(async get=>{const f=fixture();assert.deepEqual(await step(f,get(),false),{state:'not_started',reason:'submission_not_authorized'});await assert.rejects(step(f,get(),true,{environmentId:'../bad'}),{code:'explicit_provider_profile_required'});assert.equal(f.creates(),0);});
 const cli=['--provider','factory','--connection','fixture','--jobs','/tmp/jobs','--auth-file','/tmp/credential','--environment-id','env','--model','model','--reasoning-effort','low'];assert.throws(()=>parse(cli),{code:'real_provider_disabled'});assert.equal(parse([...cli,'--allow-network']).allowSubmit,undefined);assert.throws(()=>parse([...cli,'--allow-network','--mode','lite']),{code:'invalid_cloud_configuration'});
});
test('Factory 202 durable triple survives restart; 404 and stale idle are not terminal; only correlated answer completes',async()=>withStore(async(get,restart)=>{
 const f=fixture();assert.equal((await step(f,get())).state,'pending');restart();for(const p of ['not-found','running','old-idle','empty']){f.setPhase(p);assert.equal((await step(f,get())).state,'pending',p);}
 f.setPhase('waiting');assert.deepEqual(await step(f,get()),{state:'needs_review',reason:'provider_waiting'});
 f.setPhase('pages');assert.deepEqual(await step(f,get()),{state:'complete',text:'fixture final'});restart();assert.deepEqual(await step(f,get()),{state:'complete',text:'fixture final'});assert.equal(f.creates(),1);assert(f.calls.some(c=>c.query.cursor==='next'));
}));
test('Factory ambiguous accepted response or network loss never resubmits, even after restart',async()=>{
 for(const p of ['loss','wrong-status'])await withStore(async(get,restart)=>{const f=fixture();f.setPhase(p);assert.deepEqual(await step(f,get()),{state:'needs_review',reason:'submission_outcome_unknown'});restart();f.setPhase('ready');assert.deepEqual(await step(f,get()),{state:'needs_review',reason:'submission_outcome_unknown'});assert.equal(f.creates(),1);});
});
test('Factory mismatched identity, later human prompt, tool, early end, credential echo and pagination loop require review',async()=>withStore(async get=>{
 const f=fixture();await step(f,get());for(const p of ['wrong-session','wrong-user','new-user','tool','partial','secret','cycle']){f.setPhase(p);assert.equal((await step(f,get())).state,'needs_review',p);}
 f.setPhase('commentary');assert.equal((await step(f,get())).state,'pending');f.setPhase('thinking');assert.deepEqual(await step(f,get()),{state:'complete',text:'fixture final'});assert.equal(f.creates(),1);
}));
test('Factory deadline fail-closed and changed config never resubmits',async()=>withStore(async(get,restart)=>{
 const f=fixture();await step(f,get());restart();await assert.rejects(step(f,get(),true,{model:'other'}),{code:'job_input_changed'});f.setNow(31*60*1000);assert.deepEqual(await step(f,get()),{state:'needs_review',reason:'provider_deadline_exceeded'});assert.equal(f.creates(),1);
}));
