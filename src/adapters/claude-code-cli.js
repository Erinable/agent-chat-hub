'use strict';
// Bare, reply-only print-mode Claude Code handler. Existing subscription
// login is not used in bare mode; a separately approved provider key and
// budget are required at real invocation.
const fs=require('node:fs');
const {TextDecoder}=require('node:util');
const {runProvider,readInput,AdapterError}=require('./process-runner');
const {makePrompt}=require('./codex-cli');
const MAX_OUTPUT=2*1024*1024;
function readProviderKey(file){
 if(typeof file!=='string'||!file)throw new AdapterError('provider_key_required');
 let fd;
 try{
  fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.size>4096||(st.mode&0o077)!==0)throw new AdapterError('provider_key_not_private');
  const key=fs.readFileSync(fd,'utf8').trim();
  if(key.length<8||key.length>4096||/\s/.test(key))throw new AdapterError('provider_key_invalid');
  return key;
 }catch(e){throw e instanceof AdapterError?e:new AdapterError('provider_key_unavailable');}
 finally{if(fd!==undefined)fs.closeSync(fd);}
}
function argsFor(budget){
 if(typeof budget!=='number'||!Number.isFinite(budget)||budget<=0||budget>100)throw new AdapterError('explicit_budget_required');
 return ['--bare','--print','--output-format','json','--tools','','--disallowedTools','mcp__*',
  '--permission-prompts','none','--no-session-persistence','--max-turns','1','--max-budget-usd',String(budget),
  'Reply only to the provided hub message data. Do not use tools or take external actions.'];
}
function createParser(){
 const chunks=[];let size=0;
 function push(c){size+=c.length;if(size>MAX_OUTPUT)throw new AdapterError('claude_output_too_large');chunks.push(c);}
 function finish(){
  let result;
  try{result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{throw new AdapterError('claude_invalid_result');}
  if(!result||typeof result!=='object'||Array.isArray(result)||result.type!=='result')throw new AdapterError('claude_invalid_result');
  if(result.is_error!==false||result.subtype!=='success')throw new AdapterError('claude_turn_failed');
  if(result.num_turns!==undefined&&result.num_turns!==1)throw new AdapterError('claude_unexpected_turn');
  if(typeof result.result!=='string'||!result.result.trim()||result.result.length>16000)throw new AdapterError('claude_incomplete_turn');
  // Even a successful provider result should never be emitted as a reply
  // if it appears to echo the explicitly supplied credential.
  return {kind:'reply',text:result.result};
 }
 return {push,finish};
}
async function runClaude(input,{keyFile,budget,binary='claude',timeoutMs=120000,spawnImpl}={}){
 const prompt=makePrompt(input),args=argsFor(budget),key=readProviderKey(keyFile);
 const parser=createParser();
 const result=await runProvider({provider:'claude',binary,timeoutMs,spawnImpl,argsFor:()=>args,prompt,parser,
  providerEnv:{ANTHROPIC_API_KEY:key}});
 if(result.text.includes(key))throw new AdapterError('claude_sensitive_output');
 return result;
}
function options(argv){
 const o={};
 for(let i=0;i<argv.length;i+=2){
  const k=argv[i],v=argv[i+1];
  if(v===undefined)throw new AdapterError('invalid_configuration');
  if(k==='--provider-key-file'&&o.keyFile===undefined)o.keyFile=v;
  else if(k==='--max-budget-usd'&&o.budget===undefined)o.budget=Number(v);
  else throw new AdapterError('invalid_configuration');
 }
 return o;
}
async function main(){
 const result=await runClaude(await readInput(),options(process.argv.slice(2)));
 console.log(JSON.stringify(result));
}
if(require.main===module)main().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof AdapterError?e.code:'claude_adapter_failed'}));process.exitCode=1;});
module.exports={runClaude,readProviderKey,argsFor,createParser};
