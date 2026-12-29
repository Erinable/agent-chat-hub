'use strict';
// Owner-selected documented ACP harness. Default-deny client permissions,
// empty temporary working dir, one prompt; no real model runs in tests.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {AcpClient,PLATFORM_PROFILES}=require('../acp-client');
const {makePrompt}=require('./codex-cli');
const {readInput,AdapterError}=require('./process-runner');
const MAX_UPDATES=2*1024*1024;
async function runAcpReply(input,{profile,timeoutMs=120000,spawnImpl}={}){
 const p=Object.hasOwn(PLATFORM_PROFILES,profile)?PLATFORM_PROFILES[profile]:null;
 if(!p||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>300000)throw new AdapterError('invalid_acp_configuration');
 const prompt=makePrompt(input),cwd=fs.mkdtempSync(path.join(os.tmpdir(),'hub-acp-'));
 let client,sessionId,bytes=0,overflow=false,closeWork;
 try{
  client=new AcpClient({command:p.command,args:p.args,cwd,requestTimeoutMs:10000,cancelGraceMs:500,spawnImpl,
   onUpdate:update=>{
    if(overflow)return;
    try{bytes+=Buffer.byteLength(JSON.stringify(update));}catch{bytes=MAX_UPDATES+1;}
    if(bytes>MAX_UPDATES){
     overflow=true;
     if(sessionId)client.cancel(sessionId);
     closeWork=client.close().catch(()=>{});
    }
   },
  });
  // ACP initialize success is only protocol negotiation. An authenticated
  // session is a separate requirement, and no MCP servers/capabilities are
  // assumed from the provider name.
  const info=await client.initialize();if(info.protocolVersion!==1)throw new AdapterError('acp_unsupported_protocol');
  if(overflow)throw new AdapterError('acp_output_too_large');
  const session=await client.newSession({cwd,mcpServers:[]});sessionId=session.sessionId;
  if(overflow)throw new AdapterError('acp_output_too_large');
  const turn=await client.prompt(sessionId,prompt,{timeoutMs});
  if(overflow)throw new AdapterError('acp_output_too_large');
  if(turn.sessionId!==sessionId||turn.stopReason!=='end_turn'||typeof turn.text!=='string'||!turn.text.trim()||turn.text.length>16000)throw new AdapterError('acp_incomplete_turn');
  return {kind:'reply',text:turn.text};
 }catch(e){
  if(overflow)throw new AdapterError('acp_output_too_large');
  if(e instanceof AdapterError)throw e;
  // Provider text/errors may contain private information. Only categories
  // cross this adapter boundary; no raw stderr, request or session ID.
  if(e?.name==='AcpTimeoutError')throw new AdapterError('acp_timeout');
  if(e?.name==='AcpExitError')throw new AdapterError('acp_exit_failed');
  throw new AdapterError('acp_session_or_turn_failed');
 }finally{
  if(closeWork)await closeWork;
  else if(client)await client.close().catch(()=>{});
  fs.rmSync(cwd,{recursive:true,force:true});
 }
}
function parse(argv){
 if(argv.length!==2||argv[0]!=='--profile')throw new AdapterError('invalid_acp_configuration');
 return {profile:argv[1]};
}
async function main(){console.log(JSON.stringify(await runAcpReply(await readInput(),parse(process.argv.slice(2)))));}
if(require.main===module)main().catch(e=>{console.error(JSON.stringify({status:'failed',code:e instanceof AdapterError?e.code:'acp_adapter_failed'}));process.exitCode=1;});
module.exports={runAcpReply};
