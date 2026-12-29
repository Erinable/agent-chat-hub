'use strict';
// Fixture-only entry point: real provider adapter code with injected local
// synthetic fetch behavior. Never uses global fetch or provider credentials.
const fs=require('node:fs');
const {createJobStore}=require('../../src/cloud/job-store');
const {createManusClient}=require('../../src/cloud/manus-v2');
const {createDevinClient}=require('../../src/cloud/devin-v3');
const {makeCloudHandler}=require('../../src/cloud/checkin-handler');
const [provider,jobFile,phaseFile,counterFile]=process.argv.slice(2);
const ID='A'.repeat(22),DID='devin-fixture',ORG='org-fixture',TOKEN='synthetic-provider-token';
const json=x=>new Response(JSON.stringify(x),{status:200});
async function fetchImpl(url,opts){
 const phase=fs.readFileSync(phaseFile,'utf8');
 if(opts.method==='POST'){
  fs.appendFileSync(counterFile,'create\n');
  if(phase==='lose')throw Error('synthetic response loss');
  if(provider==='manus')return json({ok:true,task_id:ID,share_visibility:'private'});
  return json({session_id:DID,org_id:ORG,status:'new'});
 }
 if(provider==='manus'){
  if(url.pathname.endsWith('detail'))return json({ok:true,task:{id:ID,status:phase==='ready'?'stopped':phase==='waiting'?'waiting':'running',share_visibility:'private',has_running_background_jobs:false}});
  if(url.pathname.endsWith('listMessages')&&phase==='ready')return json({ok:true,task_id:ID,messages:[{type:'structured_output_result',structured_output_result:{success:true,value:{reply:'manus fixture final'}}}],has_more:false});
 }else{
  return json({session_id:DID,org_id:ORG,status:'running',status_detail:phase==='ready'?'finished':phase==='waiting'?'waiting_for_approval':'working',
    structured_output:phase==='ready'?{reply:'devin fixture final'}:null,pull_requests:[]});
 }
 throw Error('unexpected fixture action');
}
(async()=>{
 const input=JSON.parse(fs.readFileSync(0,'utf8')),store=createJobStore(jobFile);
 const client=provider==='manus'?createManusClient({auth:{kind:'oauth',token:TOKEN},fetchImpl}):
  createDevinClient({organization:ORG,token:TOKEN,fetchImpl});
 try{console.log(JSON.stringify(await makeCloudHandler({provider,store,client,connection:'fixture-hub',allowSubmit:true,profile:'lite',mode:'lite',maxAcu:1,platform:'linux'})(input)));}
 finally{store.close();}
})().catch(()=>{process.exitCode=1;});
