'use strict';
// Original Oh My Pi (OMP) 19.8.16 strict structured-output profile.
// No provider activity on import. Distinct from Pi JSON event mode.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),{TextDecoder}=require('node:util');
const {runProvider,readInput,AdapterError}=require('./process-runner');
const {makePrompt}=require('./codex-cli'),{readProviderKey}=require('./claude-code-cli');
const VERSION='19.8.16',MAX_OUTPUT=128*1024;
const fail=x=>{throw new AdapterError('omp_'+x);};
function collect(max,finish){
 let size=0,chunks=[];
 return {push(c){size+=c.length;if(size>max)fail('output_too_large');chunks.push(c);},finish(){
  let raw;try{raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));}catch{fail('invalid_output');}
  return finish(raw);
 }};
}
function versionParser(){return collect(128,raw=>{if(raw.trim()!=='omp/'+VERSION)fail('version_mismatch');return true;});}
function schema(nonce){return {type:'object',properties:{correlation:{type:'string',const:nonce},reply:{type:'string',minLength:1,maxLength:16000}},required:['correlation','reply'],additionalProperties:false};}
function yieldParser(nonce,key){return collect(MAX_OUTPUT,raw=>{
 let x;try{x=JSON.parse(raw);}catch{fail('invalid_yield');}
 if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length!==2||x.correlation!==nonce||typeof x.reply!=='string'||!x.reply.trim()||x.reply.length>16000)fail('invalid_yield');
 if(x.reply.includes(key)||x.reply.includes(nonce))fail('sensitive_output');return {kind:'reply',text:x.reply};
});}
function safeArgs(work,config){
 return ['--cwd',work,'--untrusted-project','--config',config,'--no-session','--no-tools','--no-extensions','--no-skills','--no-context-files','--no-lsp','--no-pty','--no-title','--offline'];
}
async function runOmp(input,{allowProvider=false,model,keyFile,budget,binary='omp',timeoutMs=120000,spawnImpl}={}){
 if(allowProvider!==true||typeof model!=='string'||!/^openai\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(model))fail('explicit_provider_required');
 if(typeof budget!=='number'||!Number.isFinite(budget)||budget<=0||budget>100||!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>300000)fail('explicit_budget_required');
 const basePrompt=makePrompt(input),key=readProviderKey(keyFile),nonce=crypto.randomUUID(),prompt=basePrompt+'\nReturn the structured result using only the yield tool. The correlation value is '+nonce+'.';
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'hub-omp-private-'));
 try{
  const dir=path.join(home,'agent'),work=path.join(home,'work'),config=path.join(dir,'config.yml');
  fs.mkdirSync(dir,{mode:0o700});fs.mkdirSync(work,{mode:0o700});
  // JSON is YAML-compatible. Keep the isolated user settings and explicit
  // overlay identical; disable fallback, retries and unrelated helpers.
  fs.writeFileSync(config,JSON.stringify({enabledModels:[model],retry:{enabled:false,modelFallback:false,usageAwareFallback:false,maxRetries:0},contextPromotion:{enabled:false},compaction:{enabled:false},autoResume:false,async:{printWake:true}}),{mode:0o600});
  const env={HOME:home,XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,XDG_CACHE_HOME:home,XDG_STATE_HOME:home,PI_CODING_AGENT_DIR:dir};
  const args=safeArgs(work,config);
  await runProvider({provider:'omp',binary,timeoutMs:Math.min(timeoutMs,10000),spawnImpl,argsFor:()=>['--version'],prompt:'',parser:versionParser(),providerEnv:env});
  return await runProvider({provider:'omp',binary,timeoutMs,spawnImpl,argsFor:()=>[...args,'--print','--mode','text','--model',model,'--thinking','off','--max-time',String(Math.max(1,Math.floor(timeoutMs/1000)-1)),'--max-cost',String(budget),'--output-schema',JSON.stringify(schema(nonce)),'--output-schema-mode','strict'],
   prompt,parser:yieldParser(nonce,key),providerEnv:{...env,OPENAI_API_KEY:key}});
 }finally{fs.rmSync(home,{recursive:true,force:true});}
}
function options(argv){
 const o={};for(let i=0;i<argv.length;i++){const k=argv[i];if(k==='--allow-provider'&&!o.allowProvider)o.allowProvider=true;
  else if(k==='--provider-key-file'&&o.keyFile===undefined&&argv[i+1])o.keyFile=argv[++i];
  else if(k==='--model'&&o.model===undefined&&argv[i+1])o.model=argv[++i];
  else if(k==='--max-cost-usd'&&o.budget===undefined&&argv[i+1])o.budget=Number(argv[++i]);else fail('invalid_configuration');}
 return o;
}
if(require.main===module)(async()=>console.log(JSON.stringify(await runOmp(await readInput(),options(process.argv.slice(2))))))().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof AdapterError?e.code:'omp_adapter_failed'}));process.exitCode=1;});
module.exports={VERSION,runOmp,schema,yieldParser};
