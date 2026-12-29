'use strict';
// One-shot asynchronous provider bridge. No provider is touched on import.
// Actual network and new submissions require explicit operator enablement.
const fs=require('node:fs'),path=require('node:path');
const {CloudJobError,createJobStore}=require('./job-store');
const {createManusClient,advanceManus}=require('./manus-v2');
const {createDevinClient,advanceDevin}=require('./devin-v3');
const {createFactoryClient,advanceFactory}=require('./factory-v0');
const {createCursorClient,advanceCursor}=require('./cursor-v1');
const reason=x=>typeof x==='string'&&/^[a-z0-9_]{1,64}$/.test(x)?x:'provider_state_unconfirmed';
function makeCloudHandler({provider,store,client,connection,allowSubmit=false,profile,mode,maxAcu,platform,environmentId,model,reasoningEffort}){
 if(!['manus','devin','factory','cursor'].includes(provider)||!store||!client||typeof connection!=='string'||!connection)throw new CloudJobError('invalid_cloud_configuration');
 return async input=>{
  const options={store,client,connection,input,allowSubmit};
  const result=provider==='manus'?await advanceManus({...options,profile}):provider==='devin'?await advanceDevin({...options,mode,maxAcu,platform}):provider==='factory'?await advanceFactory({...options,environmentId,model,reasoningEffort}):await advanceCursor({...options,model});
  if(result.state==='complete')return {kind:'reply',text:result.text};
  if(result.state==='pending')return {kind:'defer',reason:reason(result.reason??'provider_pending')};
  return {kind:'needs_review',reason:reason(result.reason)};
 };
}
function privateToken(file){
 let fd;
 try{
  fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  const st=fs.fstatSync(fd);if(!st.isFile()||st.size>4096||(st.mode&0o077)!==0)throw new CloudJobError('provider_credential_not_private');
  const token=fs.readFileSync(fd,'utf8').trim();if(token.length<8||token.length>4096||/\s/.test(token))throw new CloudJobError('provider_credential_invalid');
  return token;
 }catch(e){throw e instanceof CloudJobError?e:new CloudJobError('provider_credential_unavailable');}
 finally{if(fd!==undefined)fs.closeSync(fd);}
}
function parse(argv){
 const out={};
 const names={'--provider':'provider','--connection':'connection','--jobs':'jobFile','--auth-file':'authFile','--auth-kind':'authKind','--profile':'profile',
 '--organization':'organization','--mode':'mode','--max-acu':'maxAcu','--platform':'platform','--environment-id':'environmentId','--model':'model','--reasoning-effort':'reasoningEffort'};
 for(let i=0;i<argv.length;i++){
  const k=argv[i];if(k==='--allow-network'){out.allowNetwork=true;continue;}if(k==='--allow-submit'){out.allowSubmit=true;continue;}
  const name=Object.hasOwn(names,k)?names[k]:null,v=argv[++i];if(!name||v===undefined||out[name]!==undefined)throw new CloudJobError('invalid_cloud_configuration');
  out[name]=name==='maxAcu'?Number(v):v;
 }
 if(!['manus','devin','factory','cursor'].includes(out.provider)||!out.connection||!out.jobFile||!out.authFile||!out.allowNetwork||path.resolve(out.jobFile)===path.resolve(out.authFile))
  throw new CloudJobError('real_provider_disabled');
 if(out.provider==='manus'&&(!['oauth','api-key'].includes(out.authKind)||!['lite','standard'].includes(out.profile)||out.organization!==undefined||out.maxAcu!==undefined||out.platform!==undefined||out.mode!==undefined))
  throw new CloudJobError('invalid_cloud_configuration');
 if(out.provider==='devin'&&(!out.organization||!out.mode||!out.platform||!Number.isSafeInteger(out.maxAcu)||out.authKind||out.profile))
  throw new CloudJobError('invalid_cloud_configuration');
 const factoryFields=[out.environmentId,out.model,out.reasoningEffort];
 if(out.provider==='factory'&&(factoryFields.some(x=>!x)||[out.authKind,out.profile,out.organization,out.mode,out.maxAcu,out.platform].some(x=>x!==undefined)))throw new CloudJobError('invalid_cloud_configuration');
 if(out.provider==='cursor'&&(!out.model||[out.authKind,out.profile,out.organization,out.mode,out.maxAcu,out.platform,out.environmentId,out.reasoningEffort].some(x=>x!==undefined)))throw new CloudJobError('invalid_cloud_configuration');
 if(!['factory','cursor'].includes(out.provider)&&factoryFields.some(x=>x!==undefined))throw new CloudJobError('invalid_cloud_configuration');
 return out;
}
async function readInput(){
 const chunks=[];let n=0;for await(const c of process.stdin){n+=c.length;if(n>256*1024)throw new CloudJobError('invalid_job_input');chunks.push(c);}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new CloudJobError('invalid_job_input');}
}
async function main(){
 const options=parse(process.argv.slice(2)),input=await readInput(),token=privateToken(options.authFile);
 const client=options.provider==='manus'?createManusClient({auth:{kind:options.authKind,token},allowNetwork:true}):
  options.provider==='devin'?createDevinClient({organization:options.organization,token,allowNetwork:true}):options.provider==='factory'?createFactoryClient({token,allowNetwork:true}):createCursorClient({token,allowNetwork:true});
 const store=createJobStore(options.jobFile);
 try{const result=await makeCloudHandler({...options,client,store})(input);console.log(JSON.stringify(result));}
 finally{store.close();}
}
if(require.main===module)main().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof CloudJobError?e.code:'cloud_handler_failed'}));process.exitCode=1;});
module.exports={makeCloudHandler,privateToken,parse};
