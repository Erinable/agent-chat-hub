'use strict';
// Qwen Code v0.34.0 one-shot synthetic structured-output tool contract.
// No runtime is invoked at import. A real provider needs explicit consent.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),{TextDecoder}=require('node:util');
const {runProvider,readInput,AdapterError}=require('./process-runner');
const {makePrompt}=require('./codex-cli'),{readProviderKey}=require('./claude-code-cli');
const VERSION='0.34.0',MAX_OUTPUT=2*1024*1024;
const EXCLUDED=['read_file','edit','notebook_edit','run_shell_command','get_goal','update_goal','propose_goal','exec'];
const fail=x=>{throw new AdapterError('qwen_'+x);};
const obj=x=>x&&typeof x==='object'&&!Array.isArray(x),str=x=>typeof x==='string'&&x.length>0;
function collect(max,finish){let size=0,chunks=[];return {push(c){size+=c.length;if(size>max)fail('output_too_large');chunks.push(c);},finish(){let raw;try{raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));}catch{fail('invalid_output');}return finish(raw);}};}
function schema(nonce){return {type:'object',properties:{correlation:{type:'string',const:nonce},reply:{type:'string',minLength:1,maxLength:16000}},required:['correlation','reply'],additionalProperties:false};}
function validPayload(x,nonce){return obj(x)&&Object.keys(x).length===2&&x.correlation===nonce&&typeof x.reply==='string'&&x.reply.trim()&&x.reply.length<=16000;}
function parser({session,nonce,model,key,cwd}){
 return collect(MAX_OUTPUT,raw=>{
  let rows;try{rows=JSON.parse(raw);}catch{fail('invalid_result');}
  if(!Array.isArray(rows)||rows.length<4||rows.length>256||rows.some(r=>!obj(r)||r.session_id!==session||!str(r.uuid)))fail('invalid_result');
  const [init]=rows,end=rows.at(-1);
  if(init.type!=='system'||init.subtype!=='init'||init.uuid!==session||init.qwen_code_version!==VERSION||init.model!==model||init.cwd!==cwd()||init.permission_mode!=='default'||!Array.isArray(init.tools)||init.tools.length!==1||init.tools[0]!=='structured_output'||!Array.isArray(init.mcp_servers)||init.mcp_servers.length)fail('profile_mismatch');
  if(end.type!=='result'||end.subtype!=='success'||end.is_error!==false||end.terminal_reason!=='completed'||end.num_turns!==1||!Array.isArray(end.permission_denials)||end.permission_denials.length||!validPayload(end.structured_result,nonce)||end.result!==JSON.stringify(end.structured_result))fail('invalid_terminal');
  const seen=new Set([init.uuid]);let call=null,confirmed=false;
  for(const r of rows.slice(1)){
   if(seen.has(r.uuid))fail('ambiguous_result');seen.add(r.uuid);
   if(r===end)break;
   if(r.parent_tool_use_id!==null||!obj(r.message)||!Array.isArray(r.message.content)||!r.message.content.length)fail('unexpected_event');
   if(r.type==='assistant'){
    if(confirmed||r.message.role!=='assistant'||r.message.id!==r.uuid||r.message.model!==model||r.message.type!=='message')fail('unexpected_event');
    for(const b of r.message.content){
     if(!obj(b))fail('unexpected_event');
     if(b.type==='tool_use'){
      if(call||b.name!=='structured_output'||!str(b.id)||(!validPayload(b.input,nonce)&&!(obj(b.input)&&Object.keys(b.input).length===1&&b.input.__redacted==='structured_output payload (see stdout result)')))fail('unexpected_tool');
      if(validPayload(b.input,nonce)&&b.input.reply!==end.structured_result.reply)fail('invalid_terminal');
      call=b.id;
     }else if(!['text','thinking'].includes(b.type)||call)fail('unexpected_event');
    }
   }else if(r.type==='user'){
    const [b]=r.message.content;if(r.message.role!=='user'||r.message.content.length!==1||!call||confirmed||b?.type!=='tool_result'||b.tool_use_id!==call||b.is_error!==false)fail('unexpected_tool');
    confirmed=true;
   }else fail('unexpected_event');
  }
  if(!call||!confirmed)fail('incomplete_turn');
  const reply=end.structured_result.reply;if(reply.includes(key)||reply.includes(nonce))fail('sensitive_output');
  return {kind:'reply',text:reply};
 });
}
function verifySystemSettings(){
 // Never override machine policy. This narrow profile is intentionally
 // unavailable with a machine-level Qwen configuration or custom policy path.
 if(process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH||process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH)fail('system_policy_unverified');
 const base=process.platform==='linux'?'/etc/qwen-code':process.platform==='darwin'?'/Library/Application Support/QwenCode':null;
 if(!base)fail('unsupported_platform');
 for(const name of ['settings.json','system-defaults.json']){
  try{fs.lstatSync(path.join(base,name));fail('system_policy_unverified');}catch(e){if(e.code!=='ENOENT')fail('system_policy_unverified');}
 }
}
async function runQwen(input,{allowProvider=false,model,keyFile,binary='qwen',timeoutMs=120000,spawnImpl}={}){
 if(allowProvider!==true||typeof model!=='string'||!/^gpt-[A-Za-z0-9][A-Za-z0-9_.-]{0,126}$/.test(model))fail('explicit_provider_required');
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<2000||timeoutMs>120000)fail('explicit_budget_required');
 verifySystemSettings();const basePrompt=makePrompt(input),key=readProviderKey(keyFile),session=crypto.randomUUID(),nonce=crypto.randomUUID(),prompt=basePrompt+'\nSubmit only through structured_output. Copy this correlation exactly: '+nonce+'.';
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'hub-qwen-private-'));
 try{
  const qwenHome=path.join(home,'.qwen'),runtime=path.join(home,'runtime');fs.mkdirSync(qwenHome,{mode:0o700});fs.mkdirSync(runtime,{mode:0o700});
  const env={HOME:home,QWEN_HOME:qwenHome,QWEN_RUNTIME_DIR:runtime,XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,XDG_CACHE_HOME:home,XDG_STATE_HOME:home};
  const versionParser=collect(128,raw=>{if(raw.trim()!==VERSION)fail('version_mismatch');return true;});
  await runProvider({provider:'qwen',binary,timeoutMs:Math.min(timeoutMs,10000),spawnImpl,argsFor:()=>['--version'],prompt:'',parser:versionParser,providerEnv:env});
  let cwd;
  return await runProvider({provider:'qwen',binary,timeoutMs,spawnImpl,argsFor:dir=>{cwd=dir;return ['--bare','--no-chat-recording','--no-telemetry','--approval-mode','default','--auth-type','openai','--model',model,'--session-id',session,'--output-format','json','--max-session-turns','1','--max-wall-time',String(Math.floor(timeoutMs/1000)-1),'--max-tool-calls','0','--json-schema',JSON.stringify(schema(nonce)),'--exclude-tools',EXCLUDED.join(',')];},prompt,
   parser:parser({session,nonce,model,key,cwd:()=>cwd}),providerEnv:{...env,OPENAI_API_KEY:key,OPENAI_BASE_URL:'https://api.openai.com/v1',OPENAI_MODEL:model}});
 }finally{fs.rmSync(home,{recursive:true,force:true});}
}
function options(argv){const o={};for(let i=0;i<argv.length;i++){const k=argv[i];if(k==='--allow-provider'&&!o.allowProvider)o.allowProvider=true;
 else if(k==='--provider-key-file'&&o.keyFile===undefined&&argv[i+1])o.keyFile=argv[++i];
 else if(k==='--model'&&o.model===undefined&&argv[i+1])o.model=argv[++i];
 else if(k==='--max-wall-seconds'&&o.timeoutMs===undefined&&/^[0-9]+$/.test(argv[i+1]??''))o.timeoutMs=Number(argv[++i])*1000;
 else fail('invalid_configuration');}
 if(o.timeoutMs===undefined)fail('explicit_budget_required');return o;}
if(require.main===module)(async()=>console.log(JSON.stringify(await runQwen(await readInput(),options(process.argv.slice(2))))))().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof AdapterError?e.code:'qwen_adapter_failed'}));process.exitCode=1;});
module.exports={VERSION,EXCLUDED,runQwen,schema,parser};
