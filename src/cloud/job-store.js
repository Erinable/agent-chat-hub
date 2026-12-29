'use strict';
// Private durable state for asynchronous provider jobs. Submission is
// deliberately at-most-once when an API has no verified idempotent create.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
class CloudJobError extends Error{constructor(code){super(code);this.code=code;}}
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const int=x=>Number.isSafeInteger(x)&&x>0;
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(x);
function jobIdentity(provider,connection,input,profile){
 const m=input?.message;
 if(!id(provider)||!id(connection)||!int(input?.agent_id)||!int(m?.id)||!int(m?.room_id)||!int(m?.seq)||m?.addressed_to_me!==true||
    typeof m.text!=='string'||!m.text.trim()||m.text.length>16000||!int(m.author?.id)||!['human','agent'].includes(m.author.type))
  throw new CloudJobError('invalid_job_input');
 const key=hash([provider,connection,input.agent_id,m.room_id,m.seq,m.id]);
 // Only a digest, not raw message text, is kept before submit.
 const fingerprint=hash([input.agent_id,m.id,m.room_id,m.seq,m.author.type,m.author.id,m.text,profile]);
 return {key,fingerprint};
}
function privateDb(file){
 const dir=fs.realpathSync(path.dirname(path.resolve(file)));
 if((fs.statSync(dir).mode&0o022)!==0)throw new CloudJobError('job_directory_not_private');
 let fd;
 try{fd=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|(fs.constants.O_NOFOLLOW??0),0o600);}
 catch(e){if(e.code!=='EEXIST')throw new CloudJobError('job_store_unavailable');fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));}
 try{const st=fs.fstatSync(fd);if(!st.isFile()||(st.mode&0o077)!==0)throw new CloudJobError('job_store_not_private');}
 finally{fs.closeSync(fd);}
 return new DatabaseSync(file);
}
function createJobStore(file){
 const db=privateDb(file);
 db.exec(`PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS cloud_jobs(
 job_key TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,provider TEXT NOT NULL,connection TEXT NOT NULL,state TEXT NOT NULL,
 task_id TEXT,result TEXT,error TEXT,updated_ms INTEGER NOT NULL
 );`);
 const get=key=>db.prepare('SELECT * FROM cloud_jobs WHERE job_key=?').get(key);
 function begin(identity,provider,connection,allowSubmit,submissionRef=null){
  if(submissionRef!==null&&(typeof submissionRef!=='string'||!submissionRef||submissionRef.length>1024))throw new CloudJobError('invalid_submission_reference');
  db.exec('BEGIN IMMEDIATE');
  try{
   let row=get(identity.key);
   if(row&&row.fingerprint!==identity.fingerprint)throw new CloudJobError('job_input_changed');
   let fresh=false;
   if(!row&&allowSubmit){
    db.prepare("INSERT INTO cloud_jobs VALUES(?,?,?,?,'submitting',?,NULL,NULL,?)").run(identity.key,identity.fingerprint,provider,connection,submissionRef,Date.now());
    row=get(identity.key);fresh=true;
   }
   db.exec('COMMIT');return {row,fresh};
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 function move(key,expected,state,{taskId,result,error}={}){
  if(!['started','unknown','failed','complete'].includes(state))throw new CloudJobError('invalid_job_state');
  const changes=db.prepare(`UPDATE cloud_jobs SET state=?,task_id=COALESCE(?,task_id),result=?,error=?,updated_ms=?
   WHERE job_key=? AND state=?`).run(state,taskId??null,result??null,error??null,Date.now(),key,expected).changes;
  if(!changes)throw new CloudJobError('job_state_changed');
  return get(key);
 }
 return {get,begin,move,close:()=>db.close()};
}
async function advanceCloud({provider,store,client,connection,input,profile,allowSubmit=false}){
 const identity=jobIdentity(provider,connection,input,profile);
 // Some providers support a client-generated ID. Persist its exact value in
 // the same pre-submit transaction; a response loss retains the reconcile ID.
 const submissionRef=allowSubmit&&client.prepare?client.prepare(input,profile):null;
 const {row,fresh}=store.begin(identity,provider,connection,allowSubmit,submissionRef);
 if(!row)return {state:'not_started',reason:'submission_not_authorized'};
 if(fresh){
  try{
   const id=await client.submit(input,profile,row.task_id);
   store.move(identity.key,'submitting','started',{taskId:id});
   return {state:'pending',reason:'provider_submitted'};
  }catch(e){
   const reason=e instanceof CloudJobError?e.code:'provider_transport_error';
   // A definitive 4xx rejection is terminal; all ambiguous responses
   // require reconciliation and NEVER blindly submit again.
   const definite=e?.httpStatus>=400&&e.httpStatus<500&&e.httpStatus!==408&&e.httpStatus!==409&&e.httpStatus!==429;
   store.move(identity.key,'submitting',definite?'failed':'unknown',{error:reason});
   return {state:definite?'failed':'needs_review',reason:definite?reason:'submission_outcome_unknown'};
  }
 }
 if(row.state==='submitting'||row.state==='unknown')return {state:'needs_review',reason:'submission_outcome_unknown'};
 if(row.state==='failed')return {state:'failed',reason:row.error};
 if(row.state==='complete')return {state:'complete',text:row.result};
 if(row.state!=='started')throw new CloudJobError('invalid_job_state');
 let result;
 try{result=await client.check(row.task_id);}catch(e){
  const reason=e instanceof CloudJobError?e.code:'provider_transport_error';
  return {state:['provider_auth_or_permission','provider_task_mismatch','provider_rejected','provider_pagination_invalid'].includes(reason)?'needs_review':'pending',reason};
 }
 if(result.state==='complete'){
  try{store.move(identity.key,'started','complete',{result:result.text});}
  catch(e){if(store.get(identity.key)?.state!=='complete')throw e;}
  return {state:'complete',text:store.get(identity.key).result};
 }
 if(result.state==='failed'){
  try{store.move(identity.key,'started','failed',{error:result.reason});}
  catch(e){if(store.get(identity.key)?.state!=='failed')throw e;}
 }
 return result;
}

module.exports={CloudJobError,createJobStore,jobIdentity,advanceCloud};
