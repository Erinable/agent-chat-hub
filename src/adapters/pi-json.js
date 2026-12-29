'use strict';
// Reply-only Pi 1.12.0 JSON event profile. No import-time provider activity.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {TextDecoder}=require('node:util'),{isDeepStrictEqual}=require('node:util');
const {runProvider,readInput,AdapterError}=require('./process-runner');
const {makePrompt}=require('./codex-cli'),{readProviderKey}=require('./claude-code-cli');
const VERSION='1.12.0',MAX_LINE=256*1024,MAX_TOTAL=2*1024*1024;
const obj=x=>x&&typeof x==='object'&&!Array.isArray(x);
const fail=code=>{throw new AdapterError('pi_'+code);};
function createParser({prompt,model}){
 let cwd,pending=Buffer.alloc(0),total=0,state=0,user,assistant,answer;
 function userMatches(m){
  if(!obj(m)||m.role!=='user')return false;
  const content=typeof m.content==='string'?m.content:Array.isArray(m.content)&&m.content.every(x=>obj(x)&&x.type==='text'&&typeof x.text==='string')?m.content.map(x=>x.text).join(''):null;
  return typeof content==='string'&&content.trim()===prompt.trim();
 }
 function validateAssistant(m){
  if(!obj(m)||m.role!=='assistant'||m.provider!=='openai'||m.model!==model||m.stopReason!=='stop'||m.errorMessage!==undefined||m.deferred!==undefined||!Array.isArray(m.content))fail('incomplete_turn');
  if(m.content.some(x=>!obj(x)||!['text','thinking'].includes(x.type)||(x.type==='text'&&typeof x.text!=='string')))fail('unexpected_content');
  const text=m.content.filter(x=>x.type==='text').map(x=>x.text).join('\n');
  if(!text.trim()||text.length>16000)fail('incomplete_turn');
  return text;
 }
 function consume(bytes){
  if(!bytes.length||bytes.length>MAX_LINE)fail('invalid_frame');
  let e;try{e=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail('invalid_jsonl');}
  if(!obj(e)||typeof e.type!=='string')fail('invalid_jsonl');
  switch(e.type){
   case 'session':
    if(state!==0||e.version!==3||typeof e.id!=='string'||!e.id||e.cwd!==cwd)fail('unexpected_session');state=1;break;
   case 'agent_start':if(state!==1)fail('unexpected_turn');state=2;break;
   case 'turn_start':if(state!==2)fail('unexpected_turn');state=3;break;
   case 'message_start':
    if(state===3&&userMatches(e.message)){user=e.message;state=4;}
    else if(state===5&&e.message?.role==='assistant'&&Array.isArray(e.message.content)&&e.message.content.length===0){state=6;}
    else fail('unexpected_message');break;
   case 'message_update':
    if(state!==6||!['text_start','text_delta','text_end','thinking_start','thinking_delta','thinking_end'].includes(e.assistantMessageEvent?.type))fail('unexpected_update');
    break;
   case 'message_end':
    if(state===4&&userMatches(e.message)&&isDeepStrictEqual(e.message,user)){state=5;}
    else if(state===6){answer=validateAssistant(e.message);assistant=e.message;state=7;}
    else fail('unexpected_message');break;
   case 'turn_end':
    if(state!==7||!isDeepStrictEqual(e.message,assistant)||!Array.isArray(e.toolResults)||e.toolResults.length)fail('unexpected_turn');state=8;break;
   case 'agent_end':
    if(state!==8||e.willRetry!==false||!Array.isArray(e.messages)||
       !((e.messages.length===1&&isDeepStrictEqual(e.messages[0],assistant))||
         (e.messages.length===2&&isDeepStrictEqual(e.messages[0],user)&&isDeepStrictEqual(e.messages[1],assistant))))fail('unexpected_end');
    state=9;break;
   case 'agent_settled':if(state!==9||e.aborted!==false)fail('not_settled');state=10;break;
   default:fail('unexpected_event');
  }
 }
 return {setCwd(value){cwd=fs.realpathSync(value);},push(c){
  total+=c.length;if(total>MAX_TOTAL)fail('output_too_large');pending=Buffer.concat([pending,c]);
  let n;while((n=pending.indexOf(10))>=0){consume(pending.subarray(0,n));pending=pending.subarray(n+1);}
  if(pending.length>MAX_LINE)fail('invalid_frame');
 },finish(){if(pending.length||state!==10)fail('incomplete_turn');return {kind:'reply',text:answer};}};
}
function safeArgs(dir){return ['--agent-dir',dir,'--offline','--no-approve','--no-session','--no-tools','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files'];}
function modelParser(model){
 let size=0,chunks=[];return {push(c){size+=c.length;if(size>128*1024)fail('model_catalog_invalid');chunks.push(c);},finish(){
  let rows;try{rows=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).trim().split('\n').map(x=>x.trim().split(/\s+/));}catch{fail('model_catalog_invalid');}
  if(!isDeepStrictEqual(rows.shift(),['provider','model','context','max-out','thinking','images'])||rows.some(r=>r.length!==6))fail('model_catalog_invalid');
  if(rows.filter(r=>r[0]==='openai'&&r[1]===model).length!==1)fail('model_not_exact');
  return true;
 }};
}
function versionParser(){
 let bytes=Buffer.alloc(0);return {push(c){bytes=Buffer.concat([bytes,c]);if(bytes.length>128)fail('version_mismatch');},finish(){if(bytes.toString('utf8').trim()!==VERSION)fail('version_mismatch');return true;}};
}
async function runPi(input,{allowProvider=false,keyFile,model,binary='pi',timeoutMs=120000,spawnImpl}={}){
 if(allowProvider!==true||typeof model!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(model))fail('explicit_provider_required');
 const prompt=makePrompt(input),key=readProviderKey(keyFile);
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'hub-pi-private-'));
 try{
  const dir=path.join(home,'agent');fs.mkdirSync(dir,{mode:0o700});
  fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({retry:{enabled:false,provider:{maxRetries:0}},compaction:{enabled:false}}),{mode:0o600});
  const env={HOME:home,XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,XDG_CACHE_HOME:home,XDG_STATE_HOME:home,PI_CODING_AGENT_DIR:dir};
  const args=safeArgs(dir);
  // Version probe has no provider key and no user-input message.
  await runProvider({provider:'pi',binary,timeoutMs:Math.min(timeoutMs,10000),spawnImpl,argsFor:()=>[...args,'--version'],prompt:'',parser:versionParser(),providerEnv:env});
  // Pi's model flag also accepts fuzzy matches. Require one exact catalog
  // row before allowing a prompt to reach a provider, with the same offline
  // config and account boundary as the eventual invocation.
  await runProvider({provider:'pi',binary,timeoutMs:Math.min(timeoutMs,10000),spawnImpl,argsFor:()=>[...args,'--list-models',model],prompt:'',parser:modelParser(model),providerEnv:{...env,OPENAI_API_KEY:key}});
  const parser=createParser({prompt,model});
  const result=await runProvider({provider:'pi',binary,timeoutMs,spawnImpl,argsFor:cwd=>{parser.setCwd(cwd);return [...args,'--mode','json','--provider','openai','--model',model,'--thinking','off'];},prompt,parser,providerEnv:{...env,OPENAI_API_KEY:key}});
  if(result.text.includes(key))fail('sensitive_output');
  return result;
 }finally{fs.rmSync(home,{recursive:true,force:true});}
}
function options(argv){
 const o={};for(let i=0;i<argv.length;i++){const k=argv[i];if(k==='--allow-provider'&&!o.allowProvider)o.allowProvider=true;
  else if(k==='--provider-key-file'&&o.keyFile===undefined&&argv[i+1])o.keyFile=argv[++i];
  else if(k==='--model'&&o.model===undefined&&argv[i+1])o.model=argv[++i];else fail('invalid_configuration');}
 return o;
}
if(require.main===module)(async()=>console.log(JSON.stringify(await runPi(await readInput(),options(process.argv.slice(2))))))().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof AdapterError?e.code:'pi_adapter_failed'}));process.exitCode=1;});
module.exports={VERSION,runPi,createParser,safeArgs};
