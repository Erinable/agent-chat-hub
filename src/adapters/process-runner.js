'use strict';
// Shared local provider handler process boundary. No shell, no real provider
// is invoked by import. The caller supplies only provider-specific env.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');
class AdapterError extends Error{constructor(code){super(code);this.code=code;}}
const integer=x=>Number.isSafeInteger(x)&&x>0;
async function runProvider({provider,binary,timeoutMs,spawnImpl=spawn,argsFor,prompt,parser,providerEnv={}}){
 if(typeof binary!=='string'||!binary||!integer(timeoutMs)||timeoutMs>300000)throw new AdapterError('invalid_configuration');
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'hub-'+provider+'-'));
 const env={...Object.fromEntries(['PATH','HOME','LANG','LC_ALL','LC_CTYPE','TZ','TMPDIR'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]])),...providerEnv};
 const code=suffix=>provider+'_'+suffix;
 try{
  return await new Promise((resolve,reject)=>{
   let child,settled=false,timer,hard,cleanupTimer,failReason=null;
   function settle(error,result){if(settled)return;settled=true;clearTimeout(timer);clearTimeout(hard);clearTimeout(cleanupTimer);error?reject(error):resolve(result);}
   function stop(reason){
    if(settled||failReason)return;failReason=new AdapterError(reason);
    try{child?.kill('SIGTERM');}catch{}
    hard=setTimeout(()=>{try{child?.kill('SIGKILL');}catch{}},500);hard.unref();
    cleanupTimer=setTimeout(()=>settle(failReason),2000);cleanupTimer.unref();
   }
   try{child=spawnImpl(binary,argsFor(cwd),{cwd,env,shell:false,stdio:['pipe','pipe','ignore']});}catch{return settle(new AdapterError(code('spawn_failed')));}
   child.on('error',()=>stop(code('spawn_failed')));
   child.stdin.on('error',()=>stop(code('stdin_failed')));
   child.stdout.on('error',()=>stop(code('stdout_failed')));
   child.stdout.on('data',c=>{if(failReason||settled)return;try{parser.push(c);}catch(e){stop(e instanceof AdapterError?e.code:code('invalid_output'));}});
   child.on('close',status=>{
    if(failReason)return settle(failReason);
    if(status!==0)return settle(new AdapterError(code('exit_failed')));
    try{settle(null,parser.finish());}catch(e){settle(e instanceof AdapterError?e:new AdapterError(code('invalid_output')));}
   });
   timer=setTimeout(()=>stop(code('timeout')),timeoutMs);
   child.stdin.end(prompt+'\n');
  });
 }finally{fs.rmSync(cwd,{recursive:true,force:true});}
}
async function readInput(limit=256*1024){
 const chunks=[];let total=0;for await(const chunk of process.stdin){total+=chunk.length;if(total>limit)throw new AdapterError('invalid_message');chunks.push(chunk);}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new AdapterError('invalid_message');}
}
module.exports={AdapterError,runProvider,readInput};
