'use strict';
// Credential-file based standard MCP stdio bridge over the scoped Hub
// connector API. Never install or launch a provider. Stdout only JSON-RPC.
const {createConnectorClient}=require('./connector-cli');
const PROTOCOLS=['2025-11-25','2025-06-18','2025-03-26'],MAX_FRAME=256*1024,MAX_REPLY=1024*1024;
const record=x=>x&&typeof x==='object'&&!Array.isArray(x);
const idValid=x=>typeof x==='string'||Number.isSafeInteger(x);
const error=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
const result=(id,value)=>({jsonrpc:'2.0',id,result:value});
function createBridge(connector){
 let initialized=false;
 return async function handle(m){
  if(!record(m)||m.jsonrpc!=='2.0'||typeof m.method!=='string')return error(null,-32600,'Invalid request');
  const notification=!Object.hasOwn(m,'id');
  if(notification)return null; // no JSON-RPC response to notifications
  if(!idValid(m.id))return error(null,-32600,'Invalid request id');
  const id=m.id;
  if(m.method==='initialize'){
   if(initialized)return error(id,-32600,'Already initialized');
   if(!record(m.params)||typeof m.params.protocolVersion!=='string')return error(id,-32602,'Invalid initialization');
   try{await connector.identity();initialized=true;}
   catch{return error(id,-32603,'Hub connector authentication failed');}
   return result(id,{protocolVersion:PROTOCOLS.includes(m.params.protocolVersion)?m.params.protocolVersion:PROTOCOLS[0],
    capabilities:{tools:{}},serverInfo:{name:'agent-chat-hub-stdio',version:'0.1.0'},instructions:'Only scoped Hub tools. Read/ACK are separate; do not ACK unhandled work.'});
  }
  if(m.method==='ping')return result(id,{});
  if(!initialized&&['tools/list','tools/call'].includes(m.method))return error(id,-32600,'Initialize first');
  if(m.method==='tools/list'){
   try{
    const data=await connector.tools();
    if(!Array.isArray(data?.tools)||data.tools.some(t=>!record(t)||typeof t.name!=='string'||!record(t.inputSchema)))throw Error('invalid tool catalog');
    return result(id,{tools:data.tools});
   }catch{return error(id,-32603,'Hub tool discovery failed');}
  }
  if(m.method==='tools/call'){
   const p=m.params;
   if(!record(p)||typeof p.name!=='string'||!(/^[a-z][a-z0-9_]{0,63}$/.test(p.name))||(p.arguments!==undefined&&!record(p.arguments)))
    return error(id,-32602,'Invalid tool arguments');
   try{
    const data=await connector.call(p.name,p.arguments??{});
    return result(id,{content:[{type:'text',text:JSON.stringify(data)}]});
   }catch{return result(id,{content:[{type:'text',text:'Hub tool call refused or unavailable'}],isError:true});}
  }
  // No Events, resources, prompts, sampling, modern or background wake.
  return error(id,-32601,'Method not found');
 };
}
async function serve({input=process.stdin,output=process.stdout,connector}){
 const handle=createBridge(connector);let pending=Buffer.alloc(0);
 async function write(m){
  if(!m)return;
  let text=JSON.stringify(m)+'\n';
  if(Buffer.byteLength(text)>MAX_REPLY)text=JSON.stringify(error(m.id,-32603,'Hub response exceeded bridge limit'))+'\n';
  await new Promise((resolve,reject)=>output.write(text,e=>e?reject(e):resolve()));
 }
 async function frame(bytes){
  if(bytes.length>MAX_FRAME)throw Error('stdio_frame_too_large');
  let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{await write(error(null,-32700,'Parse error'));return;}
  if(!text.trim())return;
  let msg;try{msg=JSON.parse(text);}catch{await write(error(null,-32700,'Parse error'));return;}
  await write(await handle(msg));
 }
 for await(const c of input){
  pending=Buffer.concat([pending,c]);let i;
  while((i=pending.indexOf(10))>=0){const line=pending.subarray(0,i);pending=pending.subarray(i+1);await frame(line);}
  if(pending.length>MAX_FRAME)throw Error('stdio_frame_too_large');
 }
 if(pending.length)await frame(pending);
}
function parse(argv){
 const o={};
 for(let i=0;i<argv.length;i++){
  const k=argv[i];if(k==='--allow-http-loopback'&&!o.allowHttpLoopback){o.allowHttpLoopback=true;continue;}
  if(k==='--key-file'&&!o.keyFile&&argv[i+1]){o.keyFile=argv[++i];continue;}
  if(k==='--origin'&&!o.origin&&argv[i+1]){o.origin=argv[++i];continue;}
  throw Error('invalid_configuration');
 }
 if(!o.keyFile)throw Error('invalid_configuration');return o;
}
async function main(){
 // Install before writing so a broken consumer pipe cannot crash with a
 // raw stack or expose protocol data.
 process.stdout.on('error',()=>{process.exitCode=1;process.stdin.destroy();});
 const connector=createConnectorClient(parse(process.argv.slice(2)));
 await serve({connector});
}
if(require.main===module)main().catch(()=>{console.error('Hub stdio connector failed (no credentials printed)');process.exitCode=1;});
module.exports={createBridge,serve};
