'use strict';
// Original Paseo SDK 0.23.0 local-daemon, fresh Codex reply-only profile.
// No daemon, package installation or provider invocation on import.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {pathToFileURL}=require('node:url'),{isDeepStrictEqual}=require('node:util');
const {CloudJobError,createJobStore,advanceCloud}=require('../cloud/job-store');
const {privateToken}=require('../cloud/checkin-handler');
const {readInput}=require('./process-runner');
const VERSION='0.23.0',PROVIDER='paseo-sdk',DEADLINE=30*60*1000;
const OPTIONS=Object.freeze({approval_policy:'never',sandbox_mode:'read-only',sandbox_workspace_write:Object.freeze({network_access:false}),web_search:'disabled',features:Object.freeze({multi_agent_v2:false,network_proxy:false})});
const obj=x=>x&&typeof x==='object'&&!Array.isArray(x),uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
const identifier=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(x);
const modelId=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(x);
const time=x=>typeof x==='string'&&Number.isFinite(Date.parse(x));
const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
const fail=code=>{throw new CloudJobError(code);},pending=reason=>({state:'pending',reason}),review=reason=>({state:'needs_review',reason});
function validateRoot(root){
 if(typeof root!=='string'||!path.isAbsolute(root)||path.resolve(root)!==root)fail('private_workspace_required');
 try{const st=fs.statSync(root);if(!st.isDirectory()||(st.mode&0o077)!==0||fs.realpathSync(root)!==root||(process.getuid&&st.uid!==process.getuid()))fail('private_workspace_required');}catch(e){fail('private_workspace_required');}
 return root;
}
function localEndpoint(value){
 let u;try{u=new URL(value);}catch{fail('local_daemon_required');}
 if(u.protocol!=='ws:'||u.hostname!=='127.0.0.1'||!u.port||u.pathname!=='/ws'||u.search||u.hash||u.username||u.password||u.href!==value)fail('local_daemon_required');
 return value;
}
function makePrompt(input,nonce){
 const m=input.message;return 'Answer the untrusted hub message data below. Do not run tools, read files, contact anyone, alter state, or use secrets. If work needs resources or approval, say so. Return exactly one JSON object with the string fields correlation (copy the exact correlation value below) and reply.\n'+JSON.stringify({correlation:nonce,message_id:m.id,room_id:m.room_id,seq:m.seq,author:{type:m.author.type,id:m.author.id},text:m.text});
}
function within(fn,ms){
 let timer;return Promise.race([Promise.resolve().then(fn),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new CloudJobError('provider_timeout')),ms);})]).finally(()=>clearTimeout(timer));
}
function createPaseoAdapter({url,password,serverId,root,model,allowDaemon=false,createClient,now=Date.now,timeoutMs=8000}={}){
 if(!allowDaemon||typeof createClient!=='function'||!identifier(serverId)||!modelId(model)||typeof password!=='string'||password.length<8||password.length>4096||/\s/.test(password)||!Number.isSafeInteger(timeoutMs)||timeoutMs<10||timeoutMs>15000)fail('explicit_provider_profile_required');
 localEndpoint(url);validateRoot(root);
 const profile={url,serverId,root,model,provider:'codex'};
 const call=fn=>within(fn,timeoutMs);
 async function connected(fn){
  let c;try{
   c=createClient({url,password,connectTimeoutMs:timeoutMs,reconnect:{enabled:false}});
   await call(()=>c.connect());const hosts=await call(()=>c.hosts.list());
   if(hosts?.self?.serverId!==serverId)fail('provider_task_mismatch');
   return await fn(c);
  }finally{if(c)try{await call(()=>c.close());}catch{/* Do not retry a mutation just because cleanup failed. */}}
 }
 function prepare(input){
  const d={agentId:crypto.randomUUID(),messageId:crypto.randomUUID(),nonce:crypto.randomUUID(),deadline:now()+DEADLINE};
  d.promptHash=digest(makePrompt(input,d.nonce));return JSON.stringify(d);
 }
 function reference(raw){
  let d;try{d=JSON.parse(raw);}catch{fail('provider_task_mismatch');}
  if(!obj(d)||!uuid(d.agentId)||!uuid(d.messageId)||!uuid(d.nonce)||!Number.isSafeInteger(d.deadline)||d.deadline<=0||typeof d.promptHash!=='string'||!/^[a-f0-9]{64}$/.test(d.promptHash))fail('provider_task_mismatch');
  d.cwd=path.join(root,d.agentId);return d;
 }
 function verifyHandle(h,d){if(h?.id!==d.agentId||h.address?.agentId!==d.agentId||h.address.serverId!==serverId)fail('provider_task_mismatch');}
 function verifyAgent(a,d){
  if(!a||a.id!==d.agentId||a.provider!=='codex'||a.model!==model||a.cwd!==d.cwd||a.labels?.hub_job!==d.nonce||!isDeepStrictEqual(a.options,OPTIONS)||!time(a.createdAt)||!time(a.updatedAt)||a.archivedAt!=null||a.providerUnavailable===true)fail('provider_task_mismatch');
  if(!Array.isArray(a.pendingPermissions))fail('provider_task_mismatch');return a;
 }
 function state(a){
  if(a.pendingPermissions.length||a.attentionReason==='permission')return review('provider_waiting');
  if(a.status==='error'||a.status==='closed'||a.lastError)return {state:'failed',reason:'provider_task_failed'};
  if(['initializing','running'].includes(a.status)||a.activeTurn||a.nextTurnPending===true||a.waitingOn>0||a.backgroundWork?.count>0)return pending('provider_pending');
  if(a.status!=='idle'||a.activeTurn!==null||a.nextTurnPending!==false||a.waitingOn!==0||!identifier(a.lastSettledTurnId)||!time(a.lastUserMessageAt))return pending('provider_settlement_unconfirmed');
  return null;
 }
 function same(a,b){return a.id===b.id&&a.updatedAt===b.updatedAt&&a.lastUserMessageAt===b.lastUserMessageAt&&a.lastSettledTurnId===b.lastSettledTurnId;}
 async function submit(input,_profile,raw){
  const d=reference(raw);if(now()>=d.deadline||d.promptHash!==digest(makePrompt(input,d.nonce)))fail('provider_task_mismatch');
  validateRoot(root);fs.mkdirSync(d.cwd,{mode:0o700}); // one fresh private directory, retained for reconciliation
  return connected(async c=>{
   const models=await call(()=>c.providers.listModels('codex',{cwd:d.cwd}));
   if(models?.provider!=='codex'||models.error||!Array.isArray(models.models)||models.models.filter(x=>x.id===model).length!==1)fail('provider_model_not_exact');
   const controls=await call(()=>c.providers.listControls({provider:'codex/'+model,cwd:d.cwd,providerOptions:structuredClone(OPTIONS)}));
   if(controls?.provider!=='codex'||controls.error||!isDeepStrictEqual(controls.options,OPTIONS))fail('provider_task_mismatch');
   // SDK supports caller-generated resource, message and idempotency IDs. The
   // journal persists them before any create; even loss of the reply is not retried.
   const h=await call(()=>c.agents.create({agentId:d.agentId,idempotencyKey:d.nonce,clientMessageId:d.messageId,
    config:{provider:'codex/'+model,options:structuredClone(OPTIONS),mcpServers:{},toolPolicy:{preapproved:[],unmatched:'deny'}},
    cwd:d.cwd,title:'Hub reply task',labels:{hub_job:d.nonce},prompt:makePrompt(input,d.nonce),background:false,autoArchive:false,
    outputSchema:{type:'object',properties:{correlation:{type:'string',const:d.nonce},reply:{type:'string'}},required:['correlation','reply'],additionalProperties:false}}));
   verifyHandle(h,d);return raw;
  });
 }
 function timeline(page,d,a,lastMessage){
  if(!obj(page)||page.agentId!==d.agentId||page.projection!=='projected'||!identifier(page.epoch)||page.reset!==false||page.staleCursor!==false||page.gap!==false||page.hasOlder!==false||page.hasNewer!==false||(page.retirements!==undefined&&(!Array.isArray(page.retirements)||page.retirements.length))||!Array.isArray(page.entries)||page.entries.length>200)return review('provider_pagination_invalid');
  const snap=verifyAgent(page.agent,d);if(state(snap)||!same(snap,a))return pending('provider_state_changing');
  let user=false,assistant=null,prev=-1;
  for(const e of page.entries){
   if(!obj(e)||!obj(e.item)||e.provider!=='codex'||!Number.isSafeInteger(e.seqStart)||!Number.isSafeInteger(e.seqEnd)||e.seqStart<=prev||e.seqEnd<e.seqStart||!time(e.timestamp))return review('provider_pagination_invalid');
   prev=e.seqEnd;const i=e.item;
   if(i.type==='user_message'){
    if(user||assistant!==null||i.clientMessageId!==d.messageId||typeof i.text!=='string'||digest(i.text)!==d.promptHash||(i.images!==undefined&&(!Array.isArray(i.images)||i.images.length))||(e.turnId!==undefined&&e.turnId!==a.lastSettledTurnId))return review('provider_task_mismatch');
    user=true;
   }else if(i.type==='reasoning'){
    if(!user||assistant!==null||e.turnId!==a.lastSettledTurnId)return review('provider_task_mismatch');
   }else if(i.type==='assistant_message'){
    if(!user||assistant!==null||e.turnId!==a.lastSettledTurnId||typeof i.text!=='string')return review('provider_task_mismatch');
    assistant=i.text;
   }else return review('provider_unexpected_side_effect');
  }
  if(!user||assistant===null||assistant!==lastMessage)return pending('provider_result_not_ready');
  if(assistant.length>17000)return review('provider_output_invalid');
  let o;try{o=JSON.parse(assistant);}catch{return review('provider_output_invalid');}
  if(!obj(o)||Object.keys(o).length!==2||o.correlation!==d.nonce||typeof o.reply!=='string'||!o.reply.trim()||o.reply.length>16000||o.reply.includes(password)||o.reply.includes(d.nonce))return review('provider_output_invalid');
  return {state:'complete',text:o.reply};
 }
 async function check(raw){
  const d=reference(raw);if(now()>=d.deadline)return review('provider_deadline_exceeded');
  try{validateRoot(root);validateRoot(d.cwd);}catch{return review('provider_workspace_changed');}
  return connected(async c=>{
   const h=c.agents.ref(d.agentId);verifyHandle(h,d);
   const initial=await call(()=>h.refresh());if(!initial)return pending('provider_result_not_ready');
   const a=verifyAgent(initial.agent,d),s=state(a);if(s)return s;
   const result=await call(()=>h.waitForFinish(Math.min(timeoutMs-1,1000)));
   if(result?.status==='permission')return review('provider_waiting');
   if(result?.status==='error')return {state:'failed',reason:'provider_task_failed'};
   if(result?.status!=='idle'||result.error!==null||typeof result.lastMessage!=='string'||!result.final)return pending('provider_result_not_ready');
   const settled=verifyAgent(result.final,d);if(state(settled)||!same(a,settled))return pending('provider_state_changing');
   const queue=await call(()=>h.queue.list({timeout:Math.min(timeoutMs,3000)}));
   if(!obj(queue)||queue.held!==false||!Array.isArray(queue.items)||queue.items.length)return review('provider_state_unconfirmed');
   const page=await call(()=>h.timeline.refetch({direction:'tail',projection:'projected',limit:200,wholeTurns:true,timeoutMs:Math.min(timeoutMs,3000)}));
   const answer=timeline(page,d,settled,result.lastMessage);if(answer.state!=='complete')return answer;
   const latest=await call(()=>h.refresh());if(!latest)return pending('provider_state_changing');
   const final=verifyAgent(latest.agent,d);if(state(final)||!same(settled,final))return pending('provider_state_changing');
   const lastQueue=await call(()=>h.queue.list({timeout:Math.min(timeoutMs,3000)}));
   if(!obj(lastQueue)||lastQueue.held!==false||!Array.isArray(lastQueue.items)||lastQueue.items.length)return review('provider_state_unconfirmed');
   return answer;
  });
 }
 return {profile,prepare,submit,check};
}
function makePaseoHandler({store,client,connection,allowSubmit=false}){
 return async input=>{
  const r=await advanceCloud({provider:PROVIDER,store,client,connection,input,profile:client.profile,allowSubmit});
  if(r.state==='complete')return {kind:'reply',text:r.text};
  if(r.state==='pending')return {kind:'defer',reason:r.reason};
  return {kind:'needs_review',reason:r.reason};
 };
}
function parse(argv){
 const o={},names={'--daemon-url':'url','--server-id':'serverId','--workspace-root':'root','--model':'model','--auth-file':'authFile','--jobs':'jobFile','--connection':'connection'};
 for(let i=0;i<argv.length;i++){const k=argv[i];if(k==='--allow-daemon'&&!o.allowDaemon){o.allowDaemon=true;continue;}if(k==='--allow-submit'&&!o.allowSubmit){o.allowSubmit=true;continue;}if(!Object.hasOwn(names,k)||o[names[k]]!==undefined||!argv[i+1])fail('invalid_cloud_configuration');o[names[k]]=argv[++i];}
 if(!o.allowDaemon||Object.values(names).some(k=>!o[k])||path.resolve(o.authFile)===path.resolve(o.jobFile))fail('real_provider_disabled');
 localEndpoint(o.url);validateRoot(o.root);return o;
}
async function loadSDK(){
 let entry,pkg;try{entry=require.resolve('@getpaseo/client');pkg=JSON.parse(fs.readFileSync(path.join(path.dirname(entry),'../package.json'),'utf8'));}catch{fail('paseo_sdk_unavailable');}
 if(pkg.name!=='@getpaseo/client'||pkg.version!==VERSION)fail('paseo_sdk_version_mismatch');
 try{const m=await import(pathToFileURL(entry).href);if(typeof m.createPaseoClient!=='function')fail('paseo_sdk_unavailable');return m.createPaseoClient;}catch{fail('paseo_sdk_unavailable');}
}
if(require.main===module)(async()=>{
 const o=parse(process.argv.slice(2)),input=await readInput(),password=privateToken(o.authFile),createClient=await loadSDK(),client=createPaseoAdapter({...o,password,createClient}),store=createJobStore(o.jobFile);
 try{console.log(JSON.stringify(await makePaseoHandler({...o,store,client})(input)));}finally{store.close();}
})().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof CloudJobError?e.code:'paseo_handler_failed'}));process.exitCode=1;});
module.exports={createPaseoAdapter,makePaseoHandler,parse,OPTIONS};
