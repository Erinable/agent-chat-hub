'use strict';
// Fixture-only entry point: real provider adapter code with injected local
// synthetic fetch behavior. Never uses global fetch or provider credentials.
const fs=require('node:fs');
const {createJobStore}=require('../../src/cloud/job-store');
const {createManusClient}=require('../../src/cloud/manus-v2');
const {createDevinClient}=require('../../src/cloud/devin-v3');
const {createFactoryClient}=require('../../src/cloud/factory-v0');
const {makeCloudHandler}=require('../../src/cloud/checkin-handler');
const [provider,jobFile,phaseFile,counterFile]=process.argv.slice(2);
const ID='A'.repeat(22),DID='devin-fixture',ORG='org-fixture',TOKEN='synthetic-provider-token';
const json=(x,status=200)=>new Response(JSON.stringify(x),{status});
async function fetchImpl(url,opts){
 const phase=fs.readFileSync(phaseFile,'utf8');
 if(opts.method==='POST'){
  fs.appendFileSync(counterFile,'create\n');
  if(phase==='lose')throw Error('synthetic response loss');
  if(provider==='manus')return json({ok:true,task_id:ID,share_visibility:'private'});
  if(provider==='factory'){fs.writeFileSync(counterFile+'.prompt',JSON.parse(opts.body).prompt,{mode:0o600});return json({sessionId:'factory-session',computerId:'factory-computer',messageId:'factory-user'},202);}
  return json({session_id:DID,org_id:ORG,status:'new'});
 }
 if(provider==='manus'){
  if(url.pathname.endsWith('detail'))return json({ok:true,task:{id:ID,status:phase==='ready'?'stopped':phase==='waiting'?'waiting':'running',share_visibility:'private',has_running_background_jobs:false}});
  if(url.pathname.endsWith('listMessages')&&phase==='ready')return json({ok:true,task_id:ID,messages:[{type:'structured_output_result',structured_output_result:{success:true,value:{reply:'manus fixture final'}}}],has_more:false});
 }else if(provider==='factory'){
  if(url.pathname.endsWith('/elicitations'))return json({elicitations:phase==='waiting'?[{kind:'permission'}]:[]});
  if(url.pathname.endsWith('/messages'))return json({messages:[{id:'factory-user',role:'user',createdAt:1,content:[{type:'text',text:fs.readFileSync(counterFile+'.prompt','utf8')}]},{id:'factory-answer',role:'assistant',createdAt:2,content:[{type:'text',text:JSON.stringify({reply:'factory fixture final'})}]}],pagination:{hasMore:false,nextCursor:null}});
  return json({sessionId:'factory-session',computerId:'factory-computer',status:phase==='ready'?'idle':'running',messageCount:2,updatedAt:2});
 }else{
  return json({session_id:DID,org_id:ORG,status:'running',status_detail:phase==='ready'?'finished':phase==='waiting'?'waiting_for_approval':'working',
    structured_output:phase==='ready'?{reply:'devin fixture final'}:null,pull_requests:[]});
 }
 throw Error('unexpected fixture action');
}
(async()=>{
 const input=JSON.parse(fs.readFileSync(0,'utf8')),store=createJobStore(jobFile);
 const client=provider==='manus'?createManusClient({auth:{kind:'oauth',token:TOKEN},fetchImpl}):
  provider==='devin'?createDevinClient({organization:ORG,token:TOKEN,fetchImpl}):createFactoryClient({token:TOKEN,fetchImpl});
 try{console.log(JSON.stringify(await makeCloudHandler({provider,store,client,connection:'fixture-hub',allowSubmit:true,profile:'lite',mode:'lite',maxAcu:1,platform:'linux',environmentId:'fixture-environment',model:'fixture-model',reasoningEffort:'low'})(input)));}
 finally{store.close();}
})().catch(()=>{process.exitCode=1;});
