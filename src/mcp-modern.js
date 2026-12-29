'use strict';
// Modern 2026-07-28 JSON request/response transport subset for the OpenAI
// webhook profile. The official beta Events extension is a separate profile
// (different capabilities and error/control semantics), not advertised here.
const MODERN='2026-07-28',PREFIX='io.modelcontextprotocol/';
const VERSION=PREFIX+'protocolVersion',CAPS=PREFIX+'clientCapabilities',INFO=PREFIX+'clientInfo';
const DEFAULT_INFO={name:'agent-chat-hub',version:'0.2.0'};
const record=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const mismatch=field=>({code:-32020,message:'Header mismatch: '+field});
const bad=()=>({code:-32602,message:'Invalid modern request metadata'});
function isModernRequest(headers,body,legacyVersions){
 const version=headers['mcp-protocol-version'],meta=body.params?._meta;
 return body.method==='server/discover'||typeof meta?.[VERSION]==='string'||(typeof version==='string'&&!legacyVersions.includes(version))||(version===undefined&&headers['mcp-method']!==undefined);
}
function decodeName(raw){
 if(typeof raw!=='string'||raw.length>2048)return null;
 if(raw.startsWith('=?base64?')&&raw.endsWith('?=')){
  const encoded=raw.slice(9,-2);if(!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))return null;
  const bytes=Buffer.from(encoded,'base64');if(bytes.toString('base64')!==encoded)return null;
  try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{return null;}
 }
 if(!/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(raw))return null;
 return raw;
}
function validateModern(headers,body,supported){
 const params=body.params,meta=params?._meta,hv=headers['mcp-protocol-version'];
 if(!record(params)||!record(meta)||typeof meta[VERSION]!=='string'||!record(meta[CAPS]))return {error:bad()};
 if(meta[INFO]!==undefined&&(!record(meta[INFO])||typeof meta[INFO].name!=='string'||typeof meta[INFO].version!=='string'))return {error:bad()};
 if(typeof hv!=='string'||hv!==meta[VERSION])return {error:mismatch('MCP-Protocol-Version')};
 if(hv!==MODERN)return {error:{code:-32022,message:'Unsupported protocol version',data:{supported,requested:hv.slice(0,32)}}};
 if(headers['mcp-method']!==body.method)return {error:mismatch('Mcp-Method')};
 const nameRequired=['tools/call','resources/read','prompts/get'].includes(body.method);
 if(nameRequired||headers['mcp-name']!==undefined){
  const name=body.method==='resources/read'?params.uri:params.name;
  if(typeof name!=='string'||decodeName(headers['mcp-name'])!==name)return {error:mismatch('Mcp-Name')};
 }
 // No declared x-mcp-header fields. Reject MRTR retries: this subset never
 // produces input_required, so it has no request state to resume.
 if(Object.hasOwn(params,'inputResponses')||Object.hasOwn(params,'requestState'))return {error:{code:-32602,message:'Request continuation is not supported'}};
 const {_meta,...args}=params;return {args};
}
function result(value,cache=false){
 return {resultType:'complete',...value,_meta:{[PREFIX+'serverInfo']:DEFAULT_INFO},...(cache?{ttlMs:0,cacheScope:'private'}:{})};
}
function discovery(versions,eventAllowed){
 return result({supportedVersions:versions,capabilities:{tools:{},...(eventAllowed?{events:{}}:{})},
 instructions:'Only consented tools are exposed. Inbox metadata is not a business ACK.'},true);
}
module.exports={MODERN,isModernRequest,validateModern,result,discovery};
