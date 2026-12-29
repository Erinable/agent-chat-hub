'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const net=require('node:net');
const https=require('node:https');
const http=require('node:http');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {createApp}=require('../src/server');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StreamableHTTPClientTransport}=require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const {auth}=require('@modelcontextprotocol/sdk/client/auth.js');

const scope='messages:read';
async function getPort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const port=s.address().port;await new Promise(r=>s.close(r));return port;}
async function fixture(fn,{persistent=false,workerEnabled=false,redirectUris=[],nativeLoopbackRedirectUris=[],nativeOnly=false}={}){
 const tls=Boolean(process.env.D5_TEST_TLS_CERT);
 const port=await getPort(), origin=(tls?'https':'http')+'://127.0.0.1:'+port, resource=origin+'/mcp';
 const dir=persistent?fs.mkdtempSync(path.join(os.tmpdir(),'hub-mcp-db-')):null;
 const opts={dbPath:dir?path.join(dir,'state.db'):':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:!tls,mcpWorkerEnabled:workerEnabled,mcpRedirectUris:tls&&!nativeOnly&&redirectUris.length===0?[callback]:redirectUris,mcpNativeLoopbackRedirectUris:nativeLoopbackRedirectUris};
 let app=createApp(opts);
 const backend=await app.listen(tls?0:port);
 let proxy;
 if(tls){
  proxy=https.createServer({key:fs.readFileSync(process.env.D5_TEST_TLS_KEY),cert:fs.readFileSync(process.env.D5_TEST_TLS_CERT)},(req,res)=>{
   const upstream=http.request({host:'127.0.0.1',port:backend,method:req.method,path:req.url,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
   upstream.on('error',()=>{res.writeHead(502);res.end();});req.pipe(upstream);
  });
  await new Promise(r=>proxy.listen(port,'127.0.0.1',r));
 }
 async function request(uri,{method='GET',bearer,body,headers={},form=false}={}){
  const r=await fetch(new URL(uri,origin),{method,headers:{...(persistent?{connection:'close'}:{}),...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':form?'application/x-www-form-urlencoded':'application/json'}),...headers},...(body===undefined?{}:{body:form?new URLSearchParams(body):JSON.stringify(body)})});
  const content=await r.text();let data;try{data=JSON.parse(content);}catch{data=content;}return {status:r.status,data,headers:r.headers};
 }
 async function ok(uri,params){const r=await request(uri,params);assert(r.status>=200&&r.status<300,uri+' '+r.status);return r.data;}
 try{
  const a=await ok('/api/auth/register',{method:'POST',body:{email:'a@example.test',name:'A',password:'testpass'}});
  const b=await ok('/api/auth/register',{method:'POST',body:{email:'b@example.test',name:'B',password:'testpass'}});
  async function agent(owner,name){return ok('/api/agents',{method:'POST',bearer:owner.token,body:{name}});}
  const ag=await agent(a,'Muse'), other=await agent(b,'Other');
  async function room(owner,agent,name){const r=(await ok('/api/rooms',{method:'POST',bearer:owner.token,body:{name}})).room;
   await ok('/api/rooms/'+r.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id}});
   await ok('/api/rooms/'+r.id+'/messages',{method:'POST',bearer:owner.token,body:{text:'fixture '+name,op_key:name}});return r;}
  const ar=await room(a,ag,'A room'),br=await room(b,other,'B room');
  const probe=await ok('/api/agents/'+ag.agent.id+'/wake-probe',{method:'POST',bearer:a.token,body:{}});
  const f={app,origin,resource,request,ok,a,b,ag,other,ar,br,probe};
  f.restart=async(overrides={})=>{assert(persistent&&!tls);await app.close();Object.assign(opts,overrides);app=createApp(opts);await app.listen(port);f.app=app;};
  await fn(f);
 }finally{if(proxy){proxy.closeAllConnections();await new Promise(r=>proxy.close(r));}await app.close();if(dir)fs.rmSync(dir,{recursive:true,force:true});}
}
const verifier=()=>crypto.randomBytes(48).toString('base64url');
const challenge=v=>crypto.createHash('sha256').update(v).digest('base64url');
const callback='https://client.example.test/callback';
async function register(f,override={}){return f.ok('/oauth/register',{method:'POST',body:{client_name:'Test client',redirect_uris:[callback],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],...override}});}
function authorizeUrl(f,c,v,override={}){return '/oauth/authorize?'+new URLSearchParams({client_id:c.client_id,response_type:'code',redirect_uri:callback,code_challenge:challenge(v),code_challenge_method:'S256',scope,resource:f.resource,state:'fixture-state',...override});}
async function consent(f,url,owner=f.a,agent=f.ag){
 const page=await f.ok(url);
 const id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)?.[1];assert(id);
 const result=await f.ok('/oauth/consent',{method:'POST',bearer:owner.token,body:{request_id:id,agent_id:agent.agent.id}});
 const redirect=new URL(result.redirect);assert.equal(redirect.searchParams.get('state'),'fixture-state');return {code:redirect.searchParams.get('code'),id};
}
function exchange(f,c,v,code,override={}){return f.request('/oauth/token',{method:'POST',form:true,body:{client_id:c.client_id,grant_type:'authorization_code',code,code_verifier:v,redirect_uri:callback,resource:f.resource,...override}});}
function refresh(f,c,refreshToken,override={}){return f.request('/oauth/token',{method:'POST',form:true,body:{client_id:c.client_id,grant_type:'refresh_token',refresh_token:refreshToken,resource:f.resource,...override}});}
function rpc(f,bearer,method,params={},headers={}){return f.request('/mcp',{method:'POST',bearer,headers:{accept:'application/json, text/event-stream',...headers},body:{jsonrpc:'2.0',id:1,method,params}});}

test('official SDK 1.32.3 discovers, DCR registers, completes consent/PKCE, negotiates and reads only bound inbox',async()=>fixture(async f=>{
 let info,tokens,codeVerifier,authorizationUrl,discovery;
 const provider={redirectUrl:callback,clientMetadata:{redirect_uris:[callback],client_name:'Official SDK fixture',token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']},
  state:()=> 'fixture-state',clientInformation:()=>info,saveClientInformation:i=>info=i,tokens:()=>tokens,saveTokens:t=>tokens=t,saveCodeVerifier:v=>codeVerifier=v,codeVerifier:()=>codeVerifier,
  redirectToAuthorization:u=>authorizationUrl=u,saveDiscoveryState:d=>discovery=d,discoveryState:()=>discovery};
 // First unauthenticated challenge exposes resource metadata; SDK performs discovery and DCR.
 const challengeResp=await rpc(f,null,'tools/list');assert.equal(challengeResp.status,401);assert.match(challengeResp.headers.get('www-authenticate'),/resource_metadata=/);
 assert.equal(await auth(provider,{serverUrl:new URL(f.resource),resourceMetadataUrl:new URL(f.origin+'/.well-known/oauth-protected-resource/mcp')}),'REDIRECT');
 assert(info.client_id);assert.equal(discovery.resourceMetadata.resource,f.resource);assert(authorizationUrl);
 const {code}=await consent(f,authorizationUrl);
 assert.equal(await auth(provider,{serverUrl:new URL(f.resource),authorizationCode:code}),'AUTHORIZED');
 assert(tokens.access_token);assert.equal(tokens.scope,scope);
 const client=new Client({name:'sdk-test',version:'1.0.0'});
 const transport=new StreamableHTTPClientTransport(new URL(f.resource),{authProvider:provider});
 try{
  await client.connect(transport);
  assert.equal(client.getServerVersion().name,'agent-chat-hub');
  assert.equal(transport.protocolVersion,'2025-11-25');
  const listed=await client.listTools();assert.deepEqual(listed.tools.map(t=>t.name),['inbox']);
  const result=await client.callTool({name:'inbox',arguments:{}});
  const inbox=JSON.parse(result.content[0].text);assert.deepEqual(inbox.rooms.map(x=>x.room_id),[f.ar.id]);
  assert.equal(inbox.rooms[0].pending_for_me,1);assert.equal(inbox.rooms[0].last_acked_seq,0);assert.equal(inbox.rooms[0].last_read_seq,0);
  assert.equal((await f.ok('/api/inbox',{bearer:f.ag.token})).rooms[0].last_read_seq,0);
 }finally{await client.close();}
 const renewed=await refresh(f,info,tokens.refresh_token);assert.equal(renewed.status,200);
}));

test('reject wrong redirect/resource/PKCE, cross-owner or non-human consent and code replay',async()=>fixture(async f=>{
 const c=await register(f),d=await register(f),v=verifier();
 for(const override of [{redirect_uri:'https://attacker.example.test/'},{resource:f.origin+'/other'},{code_challenge_method:'plain'},{scope:'messages:send'}]){
  assert.equal((await f.request(authorizeUrl(f,c,v,override))).status,400);
 }
 const page=await f.ok(authorizeUrl(f,c,v));const id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];
 for(const bearer of [undefined,f.ag.token,f.probe.probe_token,f.b.token]){
  const r=await f.request('/oauth/consent',{method:'POST',bearer,body:{request_id:id,agent_id:f.ag.agent.id}});assert([401,403].includes(r.status));
 }
 const approved=await f.ok('/oauth/consent',{method:'POST',bearer:f.a.token,body:{request_id:id,agent_id:f.ag.agent.id}});
 const code=new URL(approved.redirect).searchParams.get('code');
 assert.equal((await f.request('/oauth/consent',{method:'POST',bearer:f.a.token,body:{request_id:id,agent_id:f.ag.agent.id}})).status,400);
 for(const [client,override] of [[d,{}],[c,{redirect_uri:'https://client.example.test/wrong'}],[c,{code_verifier:verifier()}],[c,{resource:f.origin+'/api'}]])assert.equal((await exchange(f,client,v,code,override)).status,400);
 const good=await exchange(f,c,v,code);assert.equal(good.status,200);assert.equal((await exchange(f,c,v,code)).status,400);
 // Grant/access/refresh are stored by digest, never raw secret.
 for(const [table,raw] of [['mcp_access',good.data.access_token],['mcp_refresh',good.data.refresh_token]]){
  const rows=f.app.db.prepare('SELECT token_hash FROM '+table).all();assert(rows.every(r=>r.token_hash!==raw&&/^[a-f0-9]{64}$/.test(r.token_hash)));
 }
}));

test('bearer isolation, protocol and tool surface, refresh reuse revokes the whole grant',async()=>fixture(async f=>{
 const c=await register(f),v=verifier(),{code}=await consent(f,authorizeUrl(f,c,v));
 const t=(await exchange(f,c,v,code)).data;
 for(const bearer of [f.a.token,f.ag.token,f.probe.probe_token,t.refresh_token])assert.equal((await rpc(f,bearer,'tools/list')).status,401);
 for(const uri of ['/api/me','/api/inbox','/api/wake/probe'])assert.equal((await f.request(uri,{bearer:t.access_token})).status,401);
 assert.equal((await rpc(f,t.access_token,'tools/list',{}, {'mcp-protocol-version':'2026-07-28'})).status,400);
 assert.equal((await rpc(f,t.access_token,'tools/list',{}, {origin:'https://evil.example.test'})).status,403);
 assert.equal((await rpc(f,t.access_token,'tools/call',{name:'send_message',arguments:{}})).data.error.code,-32602);
 assert.equal((await rpc(f,t.access_token,'tools/call',{name:'inbox',arguments:{agent_id:f.other.agent.id}})).data.error.code,-32602);
 const r=await refresh(f,c,t.refresh_token);assert.equal(r.status,200);
 assert.equal((await rpc(f,r.data.access_token,'tools/list')).status,200);
 assert.equal((await refresh(f,c,t.refresh_token)).status,400);
 assert.equal((await rpc(f,t.access_token,'tools/list')).status,401);
 assert.equal((await rpc(f,r.data.access_token,'tools/list')).status,401);
 assert.equal((await refresh(f,c,r.data.refresh_token)).status,400);
}));

test('owner grant revocation and agent revocation invalidate access and refresh immediately',async()=>fixture(async f=>{
 const c=await register(f),v=verifier(),{code}=await consent(f,authorizeUrl(f,c,v));const t=(await exchange(f,c,v,code)).data;
 const grants=await f.ok('/api/mcp/grants',{bearer:f.a.token});assert.equal(grants.grants.length,1);const id=grants.grants[0].id;
 assert.equal((await f.request('/api/mcp/grants?id='+id,{method:'DELETE',bearer:f.b.token})).status,404);
 assert.equal((await f.request('/api/mcp/grants?id='+id,{method:'DELETE',bearer:f.a.token})).status,200);
 assert.equal((await rpc(f,t.access_token,'tools/list')).status,401);
 assert.equal((await refresh(f,c,t.refresh_token)).status,400);
 const w=verifier(),next=await consent(f,authorizeUrl(f,c,w)),t2=(await exchange(f,c,w,next.code)).data;
 await f.ok('/api/agents/'+f.ag.agent.id+'/revoke',{method:'POST',bearer:f.a.token,body:{}});
 assert.equal((await rpc(f,t2.access_token,'tools/list')).status,401);
 assert.equal((await refresh(f,c,t2.refresh_token)).status,400);
}));

test('same official SDK flow over certificate-validated local HTTPS reverse proxy',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-d5-tls-'));
 try{
  const key=path.join(dir,'key.pem'),cert=path.join(dir,'cert.pem');
  const generate=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{encoding:'utf8'});
  assert.equal(generate.status,0,'fixture certificate generation failed');
  const env={...process.env,D5_TEST_TLS_KEY:key,D5_TEST_TLS_CERT:cert,NODE_EXTRA_CA_CERTS:cert};
  delete env.NODE_TEST_CONTEXT;
  const result=spawnSync(process.execPath,['--test','--test-name-pattern','^(official SDK 1.32.3 discovers|D6: explicit worker scopes|native-only policy admits|official SDK native loopback)',__filename],{env,encoding:'utf8',timeout:20000});
  assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  assert.match(result.stdout,/pass 4/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('gateway disabled by default, HTTPS origin required unless explicit loopback fixture',async()=>{
 const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:''});
 const port=await app.listen(0);
 try{assert.equal((await fetch('http://127.0.0.1:'+port+'/mcp')).status,404);}finally{await app.close();}
 assert.throws(()=>createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:'http://example.test'}),/HTTPS origin/);
 assert.throws(()=>createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:'https://example.test'}),/MCP_REDIRECT_URIS/);
});

test('expired access/code and explicit OAuth revocation',async()=>fixture(async f=>{
 const c=await register(f),v=verifier(),out=await consent(f,authorizeUrl(f,c,v));
 f.app.db.prepare('UPDATE mcp_codes SET expiry_ms=0').run();
 assert.equal((await exchange(f,c,v,out.code)).status,400);
 const next=await consent(f,authorizeUrl(f,c,v)),t=(await exchange(f,c,v,next.code)).data;
 f.app.db.prepare('UPDATE mcp_access SET expiry_ms=0').run();
 assert.equal((await rpc(f,t.access_token,'tools/list')).status,401);
 const r=await refresh(f,c,t.refresh_token);assert.equal(r.status,200);
 assert.equal((await f.request('/oauth/revoke',{method:'POST',form:true,body:{client_id:c.client_id,token:r.data.refresh_token}})).status,200);
 assert.equal((await rpc(f,r.data.access_token,'tools/list')).status,401);
 assert.equal((await refresh(f,c,r.data.refresh_token)).status,400);
}));

test('consent refusal does not create a grant, rejects reuse, and DCR rejects ambiguous redirect metadata',async()=>fixture(async f=>{
  for(const redirect_uris of [['http://outside.example.test/cb'],['https://client.example.test/cb#fragment'],['https://client.example.test/cb?code=preexisting'],['https://user:password@client.example.test/cb']]){
    assert.equal((await f.request('/oauth/register',{method:'POST',body:{redirect_uris}})).status,400);
  }
  const c=await register(f),v=verifier(),page=await f.ok(authorizeUrl(f,c,v));
  const id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];
  const d=await f.ok('/oauth/deny',{method:'POST',body:{request_id:id}}),redirect=new URL(d.redirect);
  assert.equal(redirect.searchParams.get('state'),'fixture-state');assert.equal(redirect.searchParams.get('error'),'access_denied');assert(!redirect.searchParams.has('code'));
  assert.equal((await f.request('/oauth/consent',{method:'POST',bearer:f.a.token,body:{request_id:id,agent_id:f.ag.agent.id}})).status,400);
  assert.equal((await f.ok('/api/mcp/grants',{bearer:f.a.token})).grants.length,0);
}));

test('authorization code, rotated refresh family, and revocation survive server restart',async()=>fixture(async f=>{
  const c=await register(f),v=verifier(),{code}=await consent(f,authorizeUrl(f,c,v));
  await f.restart();
  const t=(await exchange(f,c,v,code)).data;assert(t.access_token);
  const r=await refresh(f,c,t.refresh_token);assert.equal(r.status,200);
  await f.restart();
  assert.equal((await rpc(f,r.data.access_token,'tools/list')).status,200);
  assert.equal((await refresh(f,c,t.refresh_token)).status,400);
  await f.restart();assert.equal((await rpc(f,r.data.access_token,'tools/list')).status,401);
},{persistent:true}));

const fullScope='messages:read messages:body messages:send messages:ack';
function mcpResult(r){assert.equal(r.status,200);assert(r.data.result);return {error:!!r.data.result.isError,data:JSON.parse(r.data.result.content[0].text)};}
async function fullGrant(f,scopes=fullScope){
 const c=await register(f,{scope:scopes}),v=verifier();
 const page=await f.ok(authorizeUrl(f,c,v,{scope:scopes}));assert(page.includes(scopes));
 const {code}=await consent(f,authorizeUrl(f,c,v,{scope:scopes}));
 const result=await exchange(f,c,v,code);assert.equal(result.status,200);assert.equal(result.data.scope,scopes);
 return {client:c,tokens:result.data};
}
test('D6: explicit worker scopes, real official SDK reads, replies idempotently, ACKs and clears pending',async()=>fixture(async f=>{
 let info,tokens,codeVerifier,authorizationUrl;
 const provider={redirectUrl:callback,clientMetadata:{redirect_uris:[callback],client_name:'Worker SDK fixture',token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:fullScope},
  state:()=> 'fixture-state',clientInformation:()=>info,saveClientInformation:i=>info=i,tokens:()=>tokens,saveTokens:t=>tokens=t,saveCodeVerifier:v=>codeVerifier=v,codeVerifier:()=>codeVerifier,redirectToAuthorization:u=>authorizationUrl=u};
 assert.equal(await auth(provider,{serverUrl:new URL(f.resource),scope:fullScope}),'REDIRECT');
 const {code}=await consent(f,authorizationUrl);assert.equal(await auth(provider,{serverUrl:new URL(f.resource),authorizationCode:code}),'AUTHORIZED');assert.equal(tokens.scope,fullScope);
 const client=new Client({name:'worker-fixture',version:'1.0.0'});
 const transport=new StreamableHTTPClientTransport(new URL(f.resource),{authProvider:provider});
 try{
  await client.connect(transport);assert.equal(transport.protocolVersion,'2025-11-25');
  const listed=await client.listTools();assert.deepEqual(listed.tools.map(t=>t.name),['inbox','read_messages','reply','ack']);
  const call=async(name,args)=>{const r=await client.callTool({name,arguments:args});return {error:!!r.isError,data:JSON.parse(r.content[0].text)};};
  const room=f.ar.id,replyArgs={room_id:room,reply_to_seq:1,text:'pong fixture',op_key:'fixture-pong-1'};
  assert.equal((await call('inbox',{})).data.rooms[0].pending_for_me,1);
  assert.equal((await call('read_messages',{room_id:f.br.id})).error,true);
  assert.equal((await call('read_messages',{room_id:room,after:1})).data.code,'read_gap');
  assert.equal((await call('ack',{room_id:room,seq:1})).data.code,'ack_unread');
  assert.equal((await call('reply',replyArgs)).data.code,'reply_unread');
  const read=await call('read_messages',{room_id:room,after:0,limit:10});
  assert.equal(read.data.messages[0].text,'fixture A room');assert.equal(read.data.messages[0].addressed_to_me,true);assert.equal(read.data.last_read_seq,1);assert.equal(read.data.last_acked_seq,0);
  assert.equal((await call('inbox',{})).data.rooms[0].pending_for_me,1);
  assert.equal((await call('reply',{...replyArgs,room_id:f.br.id})).error,true);
  await f.ok('/api/rooms/'+room+'/pause',{method:'POST',bearer:f.a.token,body:{paused:true}});
  assert.equal((await call('reply',replyArgs)).data.code,'room_paused');
  await f.ok('/api/rooms/'+room+'/pause',{method:'POST',bearer:f.a.token,body:{paused:false}});
  const reply=await call('reply',replyArgs);assert.equal(reply.error,false);assert.equal(reply.data.message.reply_to_seq,1);assert.equal(reply.data.message.author.type,'agent');assert.equal(reply.data.message.author.id,f.ag.agent.id);
  const dup=await call('reply',replyArgs);assert.equal(dup.data.deduplicated,true);assert.equal(dup.data.message.id,reply.data.message.id);
  assert.equal((await call('ack',{room_id:room,seq:99})).data.code,'ack_ahead');
  const ack=await call('ack',{room_id:room,seq:1});assert.equal(ack.data.last_acked_seq,1);
  assert.equal((await call('ack',{room_id:room,seq:0})).data.last_acked_seq,1);
  assert.equal((await call('inbox',{})).data.rooms[0].pending_for_me,0);
  const ownerMessages=await f.ok('/api/rooms/'+room+'/messages',{bearer:f.a.token});
  assert.equal(ownerMessages.messages.length,2);assert.equal(ownerMessages.messages[1].id,reply.data.message.id);
  const audit=f.app.db.prepare('SELECT event,tool,status,room_id,seq,message_id FROM mcp_audit').all();
  assert(audit.some(e=>e.event==='tool_call'&&e.tool==='reply'&&e.status===201&&e.room_id===room&&e.message_id===reply.data.message.id&&e.seq===2));
  assert(audit.some(e=>e.tool==='read_messages'&&e.room_id===room&&e.seq===1));
  assert(audit.some(e=>e.tool==='ack'&&e.room_id===room&&e.seq===1));
  assert(!JSON.stringify(audit).includes('pong fixture'));assert(!JSON.stringify(audit).includes(tokens.access_token));
 }finally{await client.close();}
},{workerEnabled:true}));

test('D6: old D5 grants do not expand after worker opt-in and worker grant disabled on rollback',async()=>fixture(async f=>{
 const c=await register(f),v=verifier(),{code}=await consent(f,authorizeUrl(f,c,v)),old=(await exchange(f,c,v,code)).data;
 // Restore the actual D5-era table shape before upgrading.
 f.app.db.exec("ALTER TABLE mcp_clients DROP COLUMN scope; ALTER TABLE mcp_requests DROP COLUMN scope; ALTER TABLE mcp_codes DROP COLUMN failed_attempts; DROP TABLE mcp_ids; DROP TABLE mcp_audit");
 await f.restart({mcpWorkerEnabled:true});
 const names=(await rpc(f,old.access_token,'tools/list')).data.result.tools.map(x=>x.name);assert.deepEqual(names,['inbox']);
 assert.equal((await rpc(f,old.access_token,'tools/call',{name:'read_messages',arguments:{room_id:f.ar.id}})).data.error.code,-32602);
 assert.equal((await f.request(authorizeUrl(f,c,verifier(),{scope:fullScope}))).status,400);
 assert.equal((await refresh(f,c,old.refresh_token,{scope:fullScope})).status,400);
 const newer=await fullGrant(f);
 const subset=await fullGrant(f,'messages:read messages:body');
 assert.deepEqual((await rpc(f,subset.tokens.access_token,'tools/list')).data.result.tools.map(x=>x.name),['inbox','read_messages']);
 assert.equal((await rpc(f,subset.tokens.access_token,'tools/call',{name:'ack',arguments:{room_id:f.ar.id,seq:0}})).data.error.code,-32602);
 await f.restart({mcpWorkerEnabled:false});
 assert.equal((await rpc(f,newer.tokens.access_token,'tools/list')).status,401);
 assert.equal((await rpc(f,old.access_token,'tools/list')).status,200);
},{persistent:true}));

test('D6: bound failed PKCE attempts, grant absolute lifetime, issuer and client allowlist',async()=>fixture(async f=>{
 const c=await register(f),v=verifier(),{code}=await consent(f,authorizeUrl(f,c,v));
 for(let i=0;i<5;i++)assert.equal((await exchange(f,c,v,code,{code_verifier:verifier()})).status,400);
 assert.equal((await exchange(f,c,v,code)).status,400);
 const w=verifier(),page=await f.ok(authorizeUrl(f,c,w)),id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];
 const approved=await f.ok('/oauth/consent',{method:'POST',bearer:f.a.token,body:{request_id:id,agent_id:f.ag.agent.id}});
 assert.equal(new URL(approved.redirect).searchParams.get('iss'),f.origin);
 const t=(await exchange(f,c,w,new URL(approved.redirect).searchParams.get('code'))).data;
 f.app.db.prepare('UPDATE mcp_grants SET created_ms=? WHERE revoked_ms IS NULL').run(Date.now()-90*86400e3);
 assert.equal((await rpc(f,t.access_token,'tools/list')).status,401);assert.equal((await refresh(f,c,t.refresh_token)).status,400);
 assert.equal((await f.request('/oauth/register',{method:'POST',body:{redirect_uris:['https://unknown.example.test/cb']}})).status,400);
 assert.equal((await f.ok('/.well-known/oauth-authorization-server')).authorization_response_iss_parameter_supported,true);
},{redirectUris:[callback]}));

test('D6: prune stale unused registrations while retaining active family replay hashes',async()=>fixture(async f=>{
 const stale=await register(f),c=await register(f),v=verifier(),{code}=await consent(f,authorizeUrl(f,c,v)),t=(await exchange(f,c,v,code)).data;
 const r=await refresh(f,c,t.refresh_token);assert.equal(r.status,200);
 f.app.db.prepare('UPDATE mcp_clients SET created_ms=? WHERE client_id=?').run(Date.now()-8*86400e3,stale.client_id);
 f.app.db.prepare('UPDATE mcp_refresh SET expiry_ms=0 WHERE used_ms IS NOT NULL').run();
 await f.restart();
 await f.ok('/.well-known/oauth-authorization-server');
 assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM mcp_clients WHERE client_id=?').get(stale.client_id).n,0);
 // Even if the used token's own expiry elapsed, its replay still revokes the live family.
 assert.equal((await refresh(f,c,t.refresh_token)).status,400);
 assert.equal((await rpc(f,r.data.access_token,'tools/list')).status,401);
},{persistent:true}));

test('D6: large page does not advance through an unreturned message',async()=>fixture(async f=>{
 const {tokens}=await fullGrant(f),room=f.ar.id;
 await f.ok('/api/rooms/'+room+'/messages',{method:'POST',bearer:f.a.token,body:{text:'x'.repeat(300000),op_key:'oversize'}});
 const read=mcpResult(await rpc(f,tokens.access_token,'tools/call',{name:'read_messages',arguments:{room_id:room}}));
 assert.equal(read.data.messages.length,1);assert.equal(read.data.last_read_seq,1);
 const next=mcpResult(await rpc(f,tokens.access_token,'tools/call',{name:'read_messages',arguments:{room_id:room,after:1}}));
 assert.equal(next.error,true);assert.equal(next.data.code,'message_too_large');
 const ack=mcpResult(await rpc(f,tokens.access_token,'tools/call',{name:'ack',arguments:{room_id:room,seq:2}}));assert.equal(ack.data.code,'ack_unread');
},{workerEnabled:true}));

test('D6: token endpoint limits attempts across one registered client before IP quota',async()=>fixture(async f=>{
 const c=await register(f),other=await register(f),v=verifier();
 for(let i=0;i<30;i++)assert.equal((await exchange(f,c,v,'invalid-code')).status,400);
 const throttled=await exchange(f,c,v,'invalid-code');assert.equal(throttled.status,429);assert.equal(throttled.headers.get('retry-after'),'60');
 assert.equal((await exchange(f,other,v,'invalid-code')).status,400);
}));


const native4='http://127.0.0.1/oauth/callback',native6='http://[::1]/oauth/callback';
test('native-only policy admits a loopback port exception, then binds code to actual callback via PKCE',async()=>fixture(async f=>{
 const listener=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(Object.fromEntries(new URL(req.url,'http://127.0.0.1').searchParams)));});
 await new Promise(r=>listener.listen(0,'127.0.0.1',r));
 try{
  const actual=`http://127.0.0.1:${listener.address().port}/oauth/callback`;
  const c=await register(f,{redirect_uris:[native4]});
  const v=verifier(),page=await f.ok(authorizeUrl(f,c,v,{redirect_uri:actual}));assert(page.includes(actual));
  const id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];
  const approve=await f.ok('/oauth/consent',{method:'POST',bearer:f.a.token,body:{request_id:id,agent_id:f.ag.agent.id}});
  const u=new URL(approve.redirect);assert.equal(u.origin+u.pathname,actual);assert.equal(u.searchParams.get('iss'),f.origin);
  const result=await (await fetch(approve.redirect)).json();assert.equal(result.state,'fixture-state');assert(result.code);
  assert.equal((await exchange(f,c,v,result.code,{redirect_uri:native4})).status,400);
  const t=await exchange(f,c,v,result.code,{redirect_uri:actual});assert.equal(t.status,200);
  assert.equal((await rpc(f,t.data.access_token,'tools/list')).status,200);
  assert.equal((await exchange(f,c,v,result.code,{redirect_uri:actual})).status,400);
  assert.equal((await f.request('/oauth/register',{method:'POST',body:{redirect_uris:[callback]}})).status,400);
 }finally{listener.closeAllConnections();await new Promise(r=>listener.close(r));}
},{nativeLoopbackRedirectUris:[native4],nativeOnly:true}));

test('native callback policy rejects alternate hosts, paths, queries, fragments and parser aliases; web callbacks stay exact',async()=>fixture(async f=>{
 const illegal=['http://localhost:9999/oauth/callback','http://127.1:9999/oauth/callback','http://2130706433:9999/oauth/callback','http://127.0.0.1.example.test:9999/oauth/callback','http://127.0.0.2:9999/oauth/callback','http://127.0.0.1:65536/oauth/callback','http://127.0.0.1:0/oauth/callback','http://127.0.0.1:080/oauth/callback','http://[::ffff:127.0.0.1]:9999/oauth/callback','http://127.0.0.1:9999/oauth/other','http://127.0.0.1:9999/oauth/../oauth/callback','http://127.0.0.1:9999/oauth/%63allback','http://127.0.0.1:9999/oauth/callback?x=1','http://127.0.0.1:9999/oauth/callback#x','http://user@127.0.0.1:9999/oauth/callback','http://127.0.0.1:9999/oauth/callback\n'];
 const c=await register(f,{redirect_uris:[native4]});const v=verifier();
 for(const uri of illegal){assert.equal((await f.request('/oauth/register',{method:'POST',body:{redirect_uris:[uri]}})).status,400,uri);assert.equal((await f.request(authorizeUrl(f,c,v,{redirect_uri:uri}))).status,400,uri);}
 // Even the second configured host is not registered for this client.
 assert.equal((await f.request(authorizeUrl(f,c,v,{redirect_uri:'http://[::1]:49201/oauth/callback'}))).status,400);
 const c6=await register(f,{redirect_uris:['http://[::1]:49152/oauth/callback']});
 assert.equal((await f.request(authorizeUrl(f,c6,v,{redirect_uri:'http://[::1]:49201/oauth/callback'}))).status,200);
 const web=await register(f);assert.equal((await f.request(authorizeUrl(f,web,v,{redirect_uri:'https://client.example.test:8443/callback'}))).status,400);
 assert.equal((await f.request(authorizeUrl(f,web,v))).status,200);
},{redirectUris:[callback],nativeLoopbackRedirectUris:[native4,native6]}));

test('native callback policy is not implicitly enabled and malformed policy fails closed',async()=>{
 await fixture(async f=>{assert.equal((await f.request('/oauth/register',{method:'POST',body:{redirect_uris:[native4]}})).status,400);},{redirectUris:[callback]});
 for(const invalid of [[null],['http://localhost/cb'],['http://127.0.0.1:80/cb'],['http://127.0.0.1/cb?x=y'],['http://127.0.0.1/a/../cb'],[native4,native4]])
  assert.throws(()=>createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:'https://example.test',mcpNativeLoopbackRedirectUris:invalid}),/MCP_NATIVE_LOOPBACK_REDIRECT_URIS/);
 assert.throws(()=>createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:'http://127.0.0.1:9090',mcpNativeLoopbackRedirectUris:[native4]}),/MCP_ORIGIN/);
});

test('removing configured loopback callback blocks outstanding consent, denial redirect and code exchange',async()=>fixture(async f=>{
 const c=await register(f,{redirect_uris:[native4]});const v=verifier(),actual='http://127.0.0.1:49200/oauth/callback';
 const {code}=await consent(f,authorizeUrl(f,c,v,{redirect_uri:actual}));
 const page=await f.ok(authorizeUrl(f,c,v,{redirect_uri:actual}));const id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];
 await f.restart({mcpNativeLoopbackRedirectUris:[]});
 assert.equal((await f.request('/oauth/consent',{method:'POST',bearer:f.a.token,body:{request_id:id,agent_id:f.ag.agent.id}})).status,400);
 assert.equal((await f.request('/oauth/deny',{method:'POST',body:{request_id:id}})).status,400);
 assert.equal((await exchange(f,c,v,code,{redirect_uri:actual})).status,400);
},{persistent:true,redirectUris:[callback],nativeLoopbackRedirectUris:[native4]}));


test('official SDK native loopback DCR, consent, callback and MCP read',async()=>fixture(async f=>{
 const listener=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(Object.fromEntries(new URL(req.url,'http://127.0.0.1').searchParams)));});
 await new Promise(r=>listener.listen(0,'127.0.0.1',r));
 let info,tokens,codeVerifier,authorizationUrl,discovery;
 const actual=`http://127.0.0.1:${listener.address().port}/oauth/callback`;
 const provider={redirectUrl:actual,clientMetadata:{redirect_uris:[actual],client_name:'Native SDK fixture',token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']},
 state:()=> 'fixture-state',clientInformation:()=>info,saveClientInformation:i=>info=i,tokens:()=>tokens,saveTokens:t=>tokens=t,saveCodeVerifier:v=>codeVerifier=v,codeVerifier:()=>codeVerifier,
 redirectToAuthorization:u=>authorizationUrl=u,saveDiscoveryState:d=>discovery=d,discoveryState:()=>discovery};
 try{
  assert.equal(await auth(provider,{serverUrl:new URL(f.resource),resourceMetadataUrl:new URL(f.origin+'/.well-known/oauth-protected-resource/mcp')}),'REDIRECT');
  assert.equal(info.redirect_uris[0],actual);assert.equal(discovery.resourceMetadata.resource,f.resource);
  const page=await f.ok(authorizationUrl),id=page.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];assert(page.includes(actual));
  const approval=await f.ok('/oauth/consent',{method:'POST',bearer:f.a.token,body:{request_id:id,agent_id:f.ag.agent.id}});
  const result=await (await fetch(approval.redirect)).json();assert.equal(result.state,'fixture-state');assert.equal(result.iss,f.origin);
  assert.equal(await auth(provider,{serverUrl:new URL(f.resource),authorizationCode:result.code}),'AUTHORIZED');
  const client=new Client({name:'native-sdk-test',version:'1.0.0'}),transport=new StreamableHTTPClientTransport(new URL(f.resource),{authProvider:provider});
  try{await client.connect(transport);const out=await client.callTool({name:'inbox',arguments:{}});assert.deepEqual(JSON.parse(out.content[0].text).rooms.map(x=>x.room_id),[f.ar.id]);}finally{await client.close();}
 }finally{listener.closeAllConnections();await new Promise(r=>listener.close(r));}
},{nativeOnly:true,nativeLoopbackRedirectUris:[native4]}));
