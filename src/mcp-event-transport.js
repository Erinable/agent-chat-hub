'use strict';
// Original implementation of the OpenAI legacy MCP Events callback contract.
// Standard Webhooks signatures cover exactly webhook-id.timestamp.raw-body.
const crypto=require('node:crypto');
const https=require('node:https');
const dns=require('node:dns/promises');
const {isIP}=require('node:net');
const {publicAddress}=require('./worker');
class CallbackError extends Error{
 constructor(reason){super(reason);this.reason=reason;}
}
const boundedReasons=new Set(['blocked_destination','timeout','challenge_failed','transport_error','http_non_2xx']);
function reasonOf(e){return e instanceof CallbackError&&boundedReasons.has(e.reason)?e.reason:'transport_error';}
function strictBase64(raw,min,max){
 if(typeof raw!=='string'||raw.length>128||!/^[A-Za-z0-9+/]+={0,2}$/.test(raw))return null;
 const b=Buffer.from(raw,'base64');
 if(b.length<min||b.length>max||b.toString('base64')!==raw)return null;
 return b;
}
function signingKey(secret){return typeof secret==='string'&&secret.startsWith('whsec_')?strictBase64(secret.slice(6),24,64):null;}
function storageKey(raw){
 const key=strictBase64(raw,32,32);
 if(!key)throw Error('MCP_EVENT_KEY must be a canonical base64 32-byte key');
 return key;
}
function parseDestination(raw){
 if(typeof raw!=='string'||raw.length>2048)throw new CallbackError('blocked_destination');
 let u;try{u=new URL(raw);}catch{throw new CallbackError('blocked_destination');}
 if(u.protocol!=='https:'||u.username||u.password||u.hash||(u.port&&u.port!=='443'))throw new CallbackError('blocked_destination');
 const host=u.hostname.replace(/^\[|\]$/g,'');
 if(!host||(isIP(host)&&!publicAddress(host)))throw new CallbackError('blocked_destination');
 return {u,host};
}
async function bounded(promise,ms){
 let timer;
 try{return await Promise.race([promise,new Promise((_,reject)=>timer=setTimeout(()=>reject(new CallbackError('timeout')),ms))]);}
 finally{clearTimeout(timer);}
}
async function pinDestination(url,lookup=dns.lookup){
 const {u,host}=parseDestination(url);
 let answers;
 try{answers=isIP(host)?[{address:host,family:isIP(host)}]:await bounded(lookup(host,{all:true,verbatim:true}),3000);}
 catch(e){throw new CallbackError(e instanceof CallbackError?e.reason:'blocked_destination');}
 if(!Array.isArray(answers)||!answers.length||answers.some(a=>!a||isIP(a.address)!==a.family||!publicAddress(a.address)))throw new CallbackError('blocked_destination');
 return {u,pinned:answers[0]};
}
// Production HTTPS transport. The lookup result is pinned (no second DNS
// resolution), TLS verification remains enabled and no redirects are followed.
// Return only a bounded response needed for callback verification.
// Test-only pin injection is a programmatic factory, never an env switch.
function createHttpsPoster(pin=pinDestination){
 return async function post(url,body,headers,{readChallenge=false}={}){
 const {u,pinned}=await pin(url);
 if(!Buffer.isBuffer(body)||body.length>256*1024)throw new CallbackError('transport_error');
 return new Promise((resolve,reject)=>{
  const req=https.request(u,{method:'POST',family:pinned.family,agent:false,autoSelectFamily:false,
   lookup:(_host,_opts,cb)=>cb(null,pinned.address,pinned.family),
   headers:{...headers,'Content-Length':body.length}},res=>{
    const status=res.statusCode??0;
    if(status<200||status>=300||!readChallenge){res.destroy();resolve({status,body:''});return;}
    const chunks=[];let n=0;
    res.on('error',()=>reject(new CallbackError('transport_error')));
    res.on('aborted',()=>reject(new CallbackError('transport_error')));
    res.on('data',chunk=>{n+=chunk.length;if(n>4096){res.destroy();reject(new CallbackError('challenge_failed'));}else chunks.push(chunk);});
    res.on('end',()=>resolve({status,body:Buffer.concat(chunks).toString('utf8')}));
  });
  const timeout=setTimeout(()=>req.destroy(new CallbackError('timeout')),10000);
  req.once('close',()=>clearTimeout(timeout));
  req.on('error',e=>reject(new CallbackError(reasonOf(e))));
  req.end(body);
 });
 };
}
const publicHttpsPost=createHttpsPoster();
function encodeSigned({subscriptionId,eventId,secret,payload,now=Date.now()}){
 const key=signingKey(secret);
 if(!key||!/^[-_A-Za-z0-9]+$/.test(eventId)||!/^[-_A-Za-z0-9]+$/.test(subscriptionId))throw new CallbackError('transport_error');
 const body=Buffer.from(JSON.stringify(payload),'utf8');
 if(body.length>256*1024)throw new CallbackError('transport_error');
 const timestamp=String(Math.floor(now/1000));
 const signature=crypto.createHmac('sha256',key).update(eventId+'.'+timestamp+'.','utf8').update(body).digest('base64');
 return {body,headers:{'Content-Type':'application/json','webhook-id':eventId,'webhook-timestamp':timestamp,
  'webhook-signature':'v1,'+signature,'X-MCP-Subscription-Id':subscriptionId}};
}
async function verifyCallback({id,url,secret,transport=publicHttpsPost,now=Date.now()}){
 const challenge=crypto.randomBytes(32).toString('base64url'),eventId='verify_'+crypto.randomUUID();
 const {body,headers}=encodeSigned({subscriptionId:id,eventId,secret,payload:{type:'verification',challenge},now});
 let res;try{res=await bounded(transport(url,body,headers,{readChallenge:true}),14000);}catch(e){throw new CallbackError(reasonOf(e));}
 if(res.status<200||res.status>=300||typeof res.body!=='string'||Buffer.byteLength(res.body)>4096)throw new CallbackError('challenge_failed');
 let echoed;try{echoed=JSON.parse(res.body).challenge;}catch{throw new CallbackError('challenge_failed');}
 if(typeof echoed!=='string')throw new CallbackError('challenge_failed');
 const a=Buffer.from(challenge),b=Buffer.from(echoed);
 if(a.length!==b.length||!crypto.timingSafeEqual(a,b))throw new CallbackError('challenge_failed');
}
function seal(key,id,info){
 const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
 cipher.setAAD(Buffer.from(id));
 const encrypted=Buffer.concat([cipher.update(JSON.stringify(info),'utf8'),cipher.final()]);
 return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64');
}
function unseal(key,id,raw){
 try{
  const blob=Buffer.from(raw,'base64'),decipher=crypto.createDecipheriv('aes-256-gcm',key,blob.subarray(0,12));
  decipher.setAAD(Buffer.from(id));decipher.setAuthTag(blob.subarray(12,28));
  return JSON.parse(Buffer.concat([decipher.update(blob.subarray(28)),decipher.final()]).toString('utf8'));
 }catch{throw new CallbackError('transport_error');}
}
module.exports={CallbackError,reasonOf,signingKey,storageKey,parseDestination,pinDestination,createHttpsPoster,publicHttpsPost,encodeSigned,verifyCallback,seal,unseal};
