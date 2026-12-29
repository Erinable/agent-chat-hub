'use strict';
const {CloudJobError}=require('./job-store');
const MAX_BYTES=2*1024*1024;
async function responseJson(response){
 let size=0;const chunks=[];
 if(!response.body)throw new CloudJobError('provider_invalid_response');
 try{for await(const c of response.body){size+=c.length;if(size>MAX_BYTES)throw new CloudJobError('provider_response_too_large');chunks.push(Buffer.from(c));}}
 catch(e){throw e instanceof CloudJobError?e:new CloudJobError('provider_transport_error');}
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new CloudJobError('provider_invalid_response');}
}
function fixedApi({origin,headers,fetchImpl=fetch,allowNetwork=false}){
 if(fetchImpl===fetch&&!allowNetwork)throw new CloudJobError('real_provider_disabled');
 return async function request(route,{method='GET',body,query,expectedStatus,timeoutMs=10000}={}){
  if(typeof route!=='string'||!route.startsWith('/')||route.startsWith('//'))throw new CloudJobError('provider_route_invalid');
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)throw new CloudJobError('provider_timeout_invalid');
  const url=new URL(route,origin);
  if(url.origin!==origin)throw new CloudJobError('provider_route_invalid');
  if(query)url.search=new URLSearchParams(query);
  let resp;
  try{resp=await fetchImpl(url,{method,headers:{accept:'application/json',...headers,...(body?{'content-type':'application/json'}:{})},
   ...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(timeoutMs)});}
  catch{throw new CloudJobError('provider_transport_error');}
  if(!resp.ok){
   try{await resp.body?.cancel();}catch{}
   const code=resp.status===401||resp.status===403?'provider_auth_or_permission':resp.status===429?'provider_rate_limited':resp.status>=500?'provider_unavailable':'provider_rejected';
   const e=new CloudJobError(code);e.httpStatus=resp.status;throw e;
  }
  if(expectedStatus!==undefined&&resp.status!==expectedStatus){try{await resp.body?.cancel();}catch{}throw new CloudJobError('provider_invalid_response');}
  if(expectedStatus===204){if(resp.body){try{await resp.body.cancel();}catch{}throw new CloudJobError('provider_invalid_response');}return null;}
  return responseJson(resp);
 };
}
module.exports={fixedApi};
