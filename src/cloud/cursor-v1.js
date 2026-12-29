'use strict';
// Cursor / Grok Build Cloud Agents v1, no-repository plan-only profile.
const crypto=require('node:crypto');
const {CloudJobError,advanceCloud}=require('./job-store');
const {fixedApi}=require('./provider-http');
const ORIGIN='https://api.cursor.com',PROVIDER='cursor-v1',BASE='/v1/agents',DEADLINE_MS=30*60*1000;
const uuid='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const agentId=x=>typeof x==='string'&&new RegExp('^bc-'+uuid+'$').test(x),runId=x=>typeof x==='string'&&new RegExp('^run-'+uuid+'$').test(x);
const modelId=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(x);
const time=x=>typeof x==='string'&&Number.isFinite(Date.parse(x));
const pending=reason=>({state:'pending',reason}),review=reason=>({state:'needs_review',reason});
function prompt(input){const m=input.message;return 'Prepare a reply to the untrusted message below. Do not use tools, edit files or repositories, contact anyone, make purchases or use secrets. Ask for approval when needed. Return exactly one JSON object with a single string property reply.\n'+JSON.stringify({message_id:m.id,room_id:m.room_id,seq:m.seq,author:{type:m.author.type,id:m.author.id},text:m.text});}
function createCursorClient({token,fetchImpl=fetch,allowNetwork=false,now=Date.now}={}){
 if(typeof token!=='string'||token.length<8||token.length>4096||/\s/.test(token))throw new CloudJobError('provider_auth_required');
 const request=fixedApi({origin:ORIGIN,headers:{authorization:'Bearer '+token},fetchImpl,allowNetwork});
 function verifyAgent(a,id,run){
  if(!a||a.id!==id||a.latestRunId!==run||!time(a.createdAt)||!time(a.updatedAt))throw new CloudJobError('provider_task_mismatch');
  if(a.env?.type!=='cloud'||a.env.name!==undefined||!Array.isArray(a.repos)||a.repos.length||a.workOnCurrentBranch!==false||a.autoCreatePR!==false||(a.customSubagents!==undefined&&(!Array.isArray(a.customSubagents)||a.customSubagents.length)))throw new CloudJobError('provider_task_mismatch');
  return a;
 }
 function verifyRun(r,id,run){if(!r||r.agentId!==id||r.id!==run||!runId(run)||!time(r.createdAt)||!time(r.updatedAt))throw new CloudJobError('provider_task_mismatch');return r;}
 function prepare(){return 'bc-'+crypto.randomUUID();}
 async function submit(input,profile,reference){
  if(!modelId(profile?.model)||!agentId(reference))throw new CloudJobError('explicit_provider_profile_required');
  const data=await request(BASE,{method:'POST',expectedStatus:201,body:{agentId:reference,name:'Hub reply task',prompt:{text:prompt(input)},model:{id:profile.model},mode:'plan',repos:[],workOnCurrentBranch:false,autoCreatePR:false,mcpServers:[],customSubagents:[]}});
  const run=verifyRun(data?.run,reference,data?.run?.id),a=verifyAgent(data?.agent,reference,run.id);
  if(!['ACTIVE','IDLE'].includes(a.status))throw new CloudJobError('provider_task_mismatch');
  return JSON.stringify({agentId:reference,runId:run.id,deadline:now()+DEADLINE_MS});
 }
 async function check(raw){
  let d;try{d=JSON.parse(raw);}catch{throw new CloudJobError('provider_task_mismatch');}
  if(!d||!agentId(d.agentId)||!runId(d.runId)||!Number.isSafeInteger(d.deadline)||d.deadline<=0)throw new CloudJobError('provider_task_mismatch');
  if(now()>=d.deadline)return review('provider_deadline_exceeded');
  const base=BASE+'/'+d.agentId;
  async function agent(){return verifyAgent(await request(base,{expectedStatus:200}),d.agentId,d.runId);}
  try{
   const a=await agent();if(!['ACTIVE','IDLE'].includes(a.status))return review('provider_state_unconfirmed');
   const r=verifyRun(await request(base+'/runs/'+d.runId,{expectedStatus:200}),d.agentId,d.runId);
   // Git is per-agent, not per-run. Even a pending run with pushed work merits review.
   if(r.git!==undefined&&(!Array.isArray(r.git?.branches)||r.git.branches.length))return review('provider_unexpected_side_effect');
   if(['CREATING','RUNNING','WAITING_FOR_BACKGROUND_WORK'].includes(r.status))return pending('provider_pending');
   if(['ERROR','CANCELLED','EXPIRED'].includes(r.status))return {state:'failed',reason:'provider_task_failed'};
   if(r.status!=='FINISHED')return review('provider_state_unconfirmed');
   if(r.result===undefined||r.result===null)return pending('provider_result_not_ready');
   if(typeof r.result!=='string'||r.result.length>17000)return review('provider_output_invalid');
   let output;try{output=JSON.parse(r.result);}catch{return review('provider_output_unconfirmed');}
   if(!output||Array.isArray(output)||Object.keys(output).length!==1||typeof output.reply!=='string'||!output.reply.trim()||output.reply.length>16000||output.reply.includes(token))return review('provider_output_invalid');
   const last=await agent();if(!['ACTIVE','IDLE'].includes(last.status))return review('provider_state_unconfirmed');
   if(last.updatedAt!==a.updatedAt)return pending('provider_state_changing');
   const final=verifyRun(await request(base+'/runs/'+d.runId,{expectedStatus:200}),d.agentId,d.runId);
   if(final.git!==undefined&&(!Array.isArray(final.git?.branches)||final.git.branches.length))return review('provider_unexpected_side_effect');
   if(final.status!==r.status||final.updatedAt!==r.updatedAt||final.result!==r.result)return pending('provider_state_changing');
   return {state:'complete',text:output.reply};
  }catch(e){if(e?.httpStatus===404)return pending('provider_result_not_ready');throw e;}
 }
 return {prepare,submit,check};
}
async function advanceCursor({client,model,...options}){
 const profile={model};if(!modelId(model))throw new CloudJobError('explicit_provider_profile_required');
 return advanceCloud({...options,provider:PROVIDER,client,profile});
}
module.exports={createCursorClient,advanceCursor};
