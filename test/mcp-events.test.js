'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {createApp}=require('../src/server');
const {EVENT}=require('../src/mcp-events');
const {CallbackError}=require('../src/mcp-event-transport');
const SECRET='whsec_'+Buffer.alloc(32,9).toString('base64'),NEXT='whsec_'+Buffer.alloc(32,8).toString('base64');
const KEY=Buffer.alloc(32,4).toString('base64'),SCOPE='messages:read events:subscribe',FULL='messages:read messages:body messages:send messages:ack events:subscribe';
const CALLBACK_URL='https://callback.example.test/private-fixture-path';
async function port(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function digest(secret,body,headers){return 'v1,'+crypto.createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(headers['webhook-id']+'.'+headers['webhook-timestamp']+'.').update(body).digest('base64');}
async function fixture(fn,{enabled=true,worker=true,persistent=false,modern=false}={}){
 const p=await port(),origin='http://127.0.0.1:'+p,dir=persistent?fs.mkdtempSync(path.join(os.tmpdir(),'hub-events-')):null;
 const captures=[];let handler=null;
 async function transport(url,body,headers,opts){
  const payload=JSON.parse(body);captures.push({url,body:Buffer.from(body),headers:{...headers},payload,opts});
  if(handler){const out=await handler(payload);if(out)return out;}
  return {status:200,body:payload.type==='verification'?JSON.stringify({challenge:payload.challenge}):''};
 }
 const opts={dbPath:dir?path.join(dir,'db.sqlite'):':memory:',workerIntervalMs:0,mcpEventIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpWorkerEnabled:worker,mcpPairingEnabled:true,mcpEventsEnabled:enabled,mcpModernEnabled:modern,mcpEventKey:KEY,mcpEventTransport:transport};
 let app=createApp(opts);await app.listen(p);
 async function req(uri,{method='GET',bearer,body,form=false,headers={}}={}){
  const r=await fetch(origin+uri,{method,headers:{connection:'close',...(bearer?{authorization:'Bearer '+bearer}:{}),...(body!==undefined?{'content-type':form?'application/x-www-form-urlencoded':'application/json'}:{}),...headers},
   ...(body===undefined?{}:{body:form?new URLSearchParams(body):JSON.stringify(body)})});
  const raw=await r.text();let data;try{data=JSON.parse(raw);}catch{data=raw;}return {status:r.status,data};
 }
 async function ok(uri,options){const r=await req(uri,options);assert(r.status>=200&&r.status<300,uri+' '+r.status+' '+JSON.stringify(r.data));return r.data;}
 try{
  const owner=await ok('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'test-password'}});
  const other=await ok('/api/auth/register',{method:'POST',body:{email:'other@example.test',name:'Other',password:'test-password'}});
  const agent=(await ok('/api/agents',{method:'POST',bearer:owner.token,body:{name:'Fixture'}})).agent;
  const foreign=(await ok('/api/agents',{method:'POST',bearer:other.token,body:{name:'Foreign'}})).agent;
  const room=(await ok('/api/rooms',{method:'POST',bearer:owner.token,body:{name:'Room'}})).room;
  const foreignRoom=(await ok('/api/rooms',{method:'POST',bearer:other.token,body:{name:'Foreign room'}})).room;
  await ok('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:agent.id}});
  await ok('/api/rooms/'+foreignRoom.id+'/members',{method:'POST',bearer:other.token,body:{agent_id:foreign.id}});
  async function paired(scope=SCOPE,who=owner,a=agent){
   const c=await ok('/api/connector/pairings',{method:'POST',bearer:who.token,body:{agent_id:a.id,profile:'events-fixture',scope}});
   return ok('/connector/pair',{method:'POST',body:{code:c.code,profile:c.profile}});
  }
  const rpc=(bearer,method,params={})=>req('/mcp',{method:'POST',bearer,headers:{accept:'application/json, text/event-stream'},body:{jsonrpc:'2.0',id:1,method,params}});
  const post=(id,text,opKey,who=owner)=>ok('/api/rooms/'+id+'/messages',{method:'POST',bearer:who.token,body:{text,op_key:opKey}});
  const pause=value=>ok('/api/rooms/'+room.id+'/pause',{method:'POST',bearer:owner.token,body:{paused:value}});
  const params=(secret=SECRET,a=agent.id,url=CALLBACK_URL,ttlMs=undefined)=>({name:EVENT,arguments:{agent_id:a},delivery:{mode:'webhook',url,secret},...(ttlMs===undefined?{}:{ttlMs})});
  const unsubscribe=(bearer,a=agent.id,url=CALLBACK_URL)=>rpc(bearer,'events/unsubscribe',{name:EVENT,arguments:{agent_id:a},delivery:{mode:'webhook',url}});
  const f={app,origin,req,ok,owner,other,agent,foreign,room,foreignRoom,paired,rpc,post,pause,params,unsubscribe,captures,
    setHandler:x=>handler=x,restart:async(overrides={})=>{assert(persistent);await app.close();Object.assign(opts,overrides);app=createApp(opts);await app.listen(p);f.app=app;}};
  await fn(f);
 }finally{await app.close();if(dir)fs.rmSync(dir,{recursive:true,force:true});}
}
const init={protocolVersion:'2025-11-25',clientInfo:{name:'fixture',version:'1'},capabilities:{}};

test('default disabled; old grants do not acquire events',async()=>fixture(async f=>{
 const old=await f.paired('messages:read');assert.equal((await f.rpc(old.key,'initialize',init)).data.result.capabilities.events,undefined);
 assert.equal((await f.rpc(old.key,'events/list')).data.error.code,-32601);
 assert.equal((await f.req('/api/connector/pairings',{method:'POST',bearer:f.owner.token,body:{agent_id:f.agent.id,profile:'events-fixture',scope:SCOPE}})).status,400);
},{enabled:false}));

test('explicit event scope, exact own agent, catalog schema, callback errors safe, no raw storage',async()=>fixture(async f=>{
 const old=await f.paired('messages:read'),k=await f.paired(),foreign=await f.paired(SCOPE,f.other,f.foreign);
 assert.equal((await f.rpc(old.key,'initialize',init)).data.result.capabilities.events,undefined);
 assert.deepEqual((await f.rpc(old.key,'events/list')).data.result.events,[]);
 assert.equal((await f.rpc(old.key,'events/subscribe',f.params())).data.error.code,-32602);
 assert.deepEqual((await f.rpc(k.key,'initialize',init)).data.result.capabilities.events,{});
 const list=(await f.rpc(k.key,'events/list')).data.result.events;
 assert.equal(list[0].name,EVENT);assert.deepEqual(list[0].inputSchema.required,['agent_id']);assert.equal(list[0].inputSchema.properties.agent_id.type,'integer');
 assert.equal((await f.rpc(foreign.key,'events/subscribe',f.params())).data.error.code,-32602);
 assert.equal((await f.rpc(k.key,'events/subscribe',f.params(SECRET,f.agent.id,'http://127.0.0.1'))).data.error.data.reason,'blocked_destination');
 assert.equal((await f.rpc(k.key,'events/subscribe',f.params('bad'))).data.error.code,-32602);
 f.setHandler(p=>p.type==='verification'?{status:200,body:'{"challenge":"wrong"}'}:null);
 const bad=(await f.rpc(k.key,'events/subscribe',f.params())).data;assert.equal(bad.error.code,-32015);assert.equal(bad.error.data.reason,'challenge_failed');
 assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM mcp_event_subs').get().n,0);
 f.setHandler(null);
 const sub=(await f.rpc(k.key,'events/subscribe',f.params())).data.result;
 assert(sub.id.startsWith('sub_'));assert.equal(sub.cursor,null);assert.equal(sub.truncated,false);
 const stored=JSON.stringify(f.app.db.prepare('SELECT * FROM mcp_event_subs').all());assert(!stored.includes(CALLBACK_URL));assert(!stored.includes(SECRET));
}));

test('concurrent subscribe idempotent, cache and secret rotation, stable event retry, no content or cross-owner delivery',async()=>fixture(async f=>{
 const k=await f.paired(FULL),params=f.params();
 const [a,b]=await Promise.all([f.rpc(k.key,'events/subscribe',params),f.rpc(k.key,'events/subscribe',params)]);
 assert.equal(a.data.result.id,b.data.result.id);assert.equal(f.captures.length,1);
 await f.post(f.foreignRoom.id,'foreign private','foreign',f.other);assert.equal(await f.app.runEventWorkerOnce(),0);
 await f.post(f.room.id,'private fixture body','ours');
 await f.post(f.room.id,'private fixture body','ours'); // idempotent post
 assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM mcp_event_deliveries').get().n,1);
 const rotate=(await f.rpc(k.key,'events/subscribe',f.params(NEXT))).data.result;assert.equal(rotate.id,a.data.result.id);
 assert.equal(f.captures.length,2);
 f.setHandler(p=>p.type==='verification'?null:{status:503,body:'ignored secret'});
 assert.equal(await f.app.runEventWorkerOnce(),1);
 const first=f.captures.at(-1);
 assert.equal(first.payload.name,EVENT);assert.equal(first.payload.data.agent_id,f.agent.id);assert.equal(first.payload.cursor,null);
 assert(!first.body.toString().includes('private fixture body'));
 assert.equal(first.headers['webhook-signature'],digest(NEXT,first.body,first.headers)+' '+digest(SECRET,first.body,first.headers));
 const row=f.app.db.prepare('SELECT * FROM mcp_event_deliveries').get();assert.equal(row.status,'failed');assert.equal(row.last_error,'http_non_2xx');
 f.app.db.prepare('UPDATE mcp_event_deliveries SET due_ms=0').run();f.setHandler(null);
 assert.equal(await f.app.runEventWorkerOnce(),1);const second=f.captures.at(-1);
 assert.equal(second.payload.eventId,first.payload.eventId);assert.deepEqual(second.payload,first.payload);
 assert.equal(f.app.db.prepare('SELECT status FROM mcp_event_deliveries').get().status,'sent');
 // Transport acknowledgement is not a business ACK.
 const inbox=(await f.rpc(k.key,'tools/call',{name:'inbox',arguments:{}})).data.result;
 assert.equal(JSON.parse(inbox.content[0].text).rooms[0].pending_for_me,1);
}));

test('persist across restart; pause/resume, revoked/expired/unsubscribed and terminal HTTP suppress delivery',async()=>fixture(async f=>{
 const k=await f.paired(FULL);const sub=(await f.rpc(k.key,'events/subscribe',f.params())).data.result;
 await f.post(f.room.id,'first','first');await f.restart();
 assert.equal(await f.app.runEventWorkerOnce(),1);assert.equal(f.captures.at(-1).payload.data.reason,'message');
 await f.pause(true);await f.post(f.room.id,'paused','paused');assert.equal(await f.app.runEventWorkerOnce(),0);
 await f.pause(false);assert.equal(await f.app.runEventWorkerOnce(),1);assert.equal(f.captures.at(-1).payload.data.reason,'resume');
 await f.post(f.room.id,'terminal','terminal');f.setHandler(p=>p.type==='verification'?null:{status:410,body:''});
 assert.equal(await f.app.runEventWorkerOnce(),1);assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM mcp_event_deliveries WHERE status=?').get('dead').n,1);
 await f.post(f.room.id,'unsub','unsub');assert.deepEqual((await f.unsubscribe(k.key)).data.result,{});assert.deepEqual((await f.unsubscribe(k.key)).data.result,{});
 assert.equal(await f.app.runEventWorkerOnce(),0);
 f.setHandler(null);
 assert.equal((await f.rpc(k.key,'events/subscribe',f.params())).data.result.id,sub.id);
 await f.post(f.room.id,'revoked','revoked');
 await f.ok('/api/connector/keys?id='+k.key_id,{method:'DELETE',bearer:f.owner.token});
 assert.equal(await f.app.runEventWorkerOnce(),1);
 assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM mcp_event_deliveries WHERE last_error=?').get('subscription_unavailable').n,1);
},{persistent:true}));

test('subscription cannot become active after a concurrent unsubscribe or grant revoke',async()=>fixture(async f=>{
 const k=await f.paired();let unblock,started;const waiting=new Promise(r=>started=r);const release=new Promise(r=>unblock=r);
 f.setHandler(async p=>{if(p.type==='verification'){started();await release;}return null;});
 const sub=f.rpc(k.key,'events/subscribe',f.params());await waiting;
 assert.deepEqual((await f.unsubscribe(k.key)).data.result,{});unblock();
 assert.equal((await sub).data.error.code,-32602);
 assert.equal(f.app.db.prepare('SELECT COUNT(*) n FROM mcp_event_subs WHERE revoked_ms IS NULL').get().n,0);
}));

test('OAuth consent explicit scope and grant-level auth lifetime independent from refresh access token',async()=>fixture(async f=>{
 const callback='https://client.example.test/callback',resource=f.origin+'/mcp';
 const c=await f.ok('/oauth/register',{method:'POST',body:{client_name:'Fixture',redirect_uris:[callback],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:SCOPE}});
 const verifier=crypto.randomBytes(48).toString('base64url'),challenge=crypto.createHash('sha256').update(verifier).digest('base64url');
 const page=await f.ok('/oauth/authorize?'+new URLSearchParams({client_id:c.client_id,response_type:'code',redirect_uri:callback,code_challenge:challenge,code_challenge_method:'S256',scope:SCOPE,resource,state:'fixture'}));
 assert(page.includes('Subscribe to metadata-only pending inbox work notifications'));
 const id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];
 const approved=await f.ok('/oauth/consent',{method:'POST',bearer:f.owner.token,body:{request_id:id,agent_id:f.agent.id}});
 const code=new URL(approved.redirect).searchParams.get('code');
 const tokens=await f.ok('/oauth/token',{method:'POST',form:true,body:{client_id:c.client_id,grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:callback,resource}});
 const sub=(await f.rpc(tokens.access_token,'events/subscribe',f.params())).data.result;assert(sub.id);
 const refreshed=await f.ok('/oauth/token',{method:'POST',form:true,body:{client_id:c.client_id,grant_type:'refresh_token',refresh_token:tokens.refresh_token,resource}});
 assert.equal((await f.rpc(refreshed.access_token,'events/subscribe',f.params())).data.result.id,sub.id);
 const grant=(await f.ok('/api/mcp/grants',{bearer:f.owner.token})).grants[0];
 await f.post(f.room.id,'oauth','oauth');await f.ok('/api/mcp/grants?id='+grant.id,{method:'DELETE',bearer:f.owner.token});
 const before=f.captures.length;await f.app.runEventWorkerOnce();assert.equal(f.captures.length,before);
}));

test('expires without replay; ACK or pause can suppress stale work; expired lease retries preserve event id',async()=>fixture(async f=>{
 const k=await f.paired(FULL),sub=(await f.rpc(k.key,'events/subscribe',f.params(SECRET,f.agent.id,CALLBACK_URL,10000))).data.result;
 const expires=Date.parse(sub.refreshBefore);assert(expires>Date.now()&&expires<=Date.now()+10000);
 await f.post(f.room.id,'one','one');
 const row=f.app.db.prepare('SELECT * FROM mcp_event_deliveries').get();
 // Simulate process death after claiming; another worker cannot seize a live lease.
 f.app.db.prepare("UPDATE mcp_event_deliveries SET attempts=1,claim_token='dead-worker',lease_until=?").run(Date.now()+30000);
 assert.equal(await f.app.runEventWorkerOnce(),0);
 f.app.db.prepare('UPDATE mcp_event_deliveries SET lease_until=0').run();
 assert.equal(await f.app.runEventWorkerOnce(),1);assert.equal(f.captures.at(-1).payload.eventId,row.id);
 await f.post(f.room.id,'two','two');
 await f.rpc(k.key,'tools/call',{name:'read_messages',arguments:{room_id:f.room.id}});
 await f.rpc(k.key,'tools/call',{name:'ack',arguments:{room_id:f.room.id,seq:2}});
 const before=f.captures.length;assert.equal(await f.app.runEventWorkerOnce(),1);assert.equal(f.captures.length,before);
 await f.post(f.room.id,'three','three');
 f.app.db.prepare('UPDATE mcp_event_subs SET expires_ms=0').run();
 assert.equal(await f.app.runEventWorkerOnce(),1);assert.equal(f.captures.length,before);
 await f.post(f.room.id,'four','four');assert.equal(await f.app.runEventWorkerOnce(),0);
 // An expired subscription requires another challenge, no history replay.
 assert.equal((await f.rpc(k.key,'events/subscribe',f.params())).data.result.id,sub.id);
 assert.equal(await f.app.runEventWorkerOnce(),0);
}));

const MODERN='2026-07-28',META_VERSION='io.modelcontextprotocol/protocolVersion',META_CAPS='io.modelcontextprotocol/clientCapabilities';
function modernCall(f,bearer,method,params={},overrides={}){
 const meta={[META_VERSION]:MODERN,[META_CAPS]:{},'io.modelcontextprotocol/clientInfo':{name:'test-client',version:'1'}};
 const headers={accept:'application/json, text/event-stream','mcp-protocol-version':MODERN,'mcp-method':method,...(params.name?{'mcp-name':params.name}:{}),...overrides.headers};
 const body={jsonrpc:'2.0',id:1,method,params:{...params,_meta:{...meta,...overrides.meta}},...overrides.body};
 return f.req('/mcp',{method:'POST',bearer,headers,body});
}
test('modern profile opt-in, discover is stateless and scope-private, legacy initialize unchanged',async()=>fixture(async f=>{
 const k=await f.paired(FULL),old=await f.paired('messages:read');
 const r=await modernCall(f,k.key,'server/discover');assert.equal(r.status,200);
 assert.equal(r.data.result.resultType,'complete');assert.equal(r.data.result.supportedVersions[0],MODERN);
 assert.deepEqual(r.data.result.capabilities.events,{});assert.equal(r.data.result.cacheScope,'private');assert.equal(r.data.result.ttlMs,0);
 assert.equal(r.data.result._meta['io.modelcontextprotocol/serverInfo'].name,'agent-chat-hub');
 assert.equal((await modernCall(f,old.key,'server/discover')).data.result.capabilities.events,undefined);
 const legacy=(await f.rpc(k.key,'initialize',init)).data.result;
 assert.equal(legacy.protocolVersion,'2025-11-25');assert.equal(legacy.resultType,undefined);assert.deepEqual(legacy.capabilities.events,{});
 const tools=(await modernCall(f,old.key,'tools/list')).data.result;
 assert.deepEqual(tools.tools.map(t=>t.name),['inbox']);assert.equal(tools.resultType,'complete');assert.equal(tools.cacheScope,'private');
 const inbox=await modernCall(f,old.key,'tools/call',{name:'inbox',arguments:{}});
 assert.equal(inbox.data.result.resultType,'complete');assert.equal(JSON.parse(inbox.data.result.content[0].text).rooms.length,1);
 assert.equal((await modernCall(f,old.key,'tools/call',{name:'reply',arguments:{room_id:f.room.id}})).data.error.code,-32602);
 const missing=await modernCall(f,old.key,'resources/list');assert.equal(missing.status,404);assert.equal(missing.data.error.code,-32601);
 assert.equal((await modernCall(f,k.key,'initialize')).status,404);
 assert.equal((await modernCall(f,k.key,'ping')).status,404);
},{modern:true}));

test('modern header/body mismatch and missing metadata rejected before mutation; unknown version returns supported list',async()=>fixture(async f=>{
 const k=await f.paired(FULL),secret=f.params();
 for(const options of [
  {headers:{'mcp-method':'tools/list'}},
  {headers:{'mcp-protocol-version':'2025-11-25'}},
  {headers:{'mcp-name':'different'}},
 ]){
  const r=await modernCall(f,k.key,'events/subscribe',secret,options);
  assert.equal(r.status,400);assert.equal(r.data.error.code,-32020);
 }
 const missing=await modernCall(f,k.key,'events/subscribe',secret,{meta:{[META_CAPS]:null}});assert.equal(missing.status,400);assert.equal(missing.data.error.code,-32602);
 const unknown=await modernCall(f,k.key,'server/discover',{}, {headers:{'mcp-protocol-version':'2029-01-01'},meta:{[META_VERSION]:'2029-01-01'}});
 assert.equal(unknown.status,400);assert.equal(unknown.data.error.code,-32022);assert(unknown.data.error.data.supported.includes(MODERN));
 assert.equal(f.captures.length,0);
 // Valid Base64 sentinel header is decoded and compared, not executed.
 const encoded='=?base64?'+Buffer.from('inbox').toString('base64')+'?=';
 const named=await modernCall(f,k.key,'tools/call',{name:'inbox',arguments:{}},{headers:{'mcp-name':encoded}});
 assert.equal(named.status,200);assert.equal(named.data.result.resultType,'complete');
 assert.equal((await modernCall(f,k.key,'tools/call',{name:'inbox',arguments:{}},{headers:{'mcp-name':'=?base64?bad?='}})).data.error.code,-32020);
},{modern:true}));

test('modern OpenAI webhook profile reuses same authenticated subscription and durable delivery as legacy',async()=>fixture(async f=>{
 const k=await f.paired(FULL),params=f.params();
 const list=await modernCall(f,k.key,'events/list');assert.equal(list.data.result.events[0].name,EVENT);assert.equal(list.data.result.resultType,'complete');
 const sub=await modernCall(f,k.key,'events/subscribe',params);assert.equal(sub.data.result.resultType,'complete');assert(sub.data.result.id);
 const legacy=(await f.rpc(k.key,'events/subscribe',params)).data.result;assert.equal(legacy.id,sub.data.result.id);
 assert.equal(f.captures.length,1);
 await f.post(f.room.id,'fixture','modern');assert.equal(await f.app.runEventWorkerOnce(),1);
 const event=f.captures.at(-1);assert.equal(event.payload.name,EVENT);assert.equal(event.payload.cursor,null);
 const stopped=await modernCall(f,k.key,'events/unsubscribe',{name:EVENT,arguments:{agent_id:f.agent.id},delivery:{mode:'webhook',url:CALLBACK_URL}});
 assert.equal(stopped.data.result.resultType,'complete');await f.post(f.room.id,'after stop','after');assert.equal(await f.app.runEventWorkerOnce(),0);
},{modern:true}));

test('modern remains disabled by default and does not leak discovery or mutate events',async()=>fixture(async f=>{
 const k=await f.paired();
 const r=await modernCall(f,k.key,'server/discover');assert.equal(r.status,400);assert.equal(r.data.error,'unsupported_protocol_version');
 assert.deepEqual((await f.rpc(k.key,'initialize',init)).data.result.capabilities.events,{});
}));
