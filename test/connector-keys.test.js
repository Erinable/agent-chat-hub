'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const {spawn}=require('node:child_process');
const {createApp}=require('../src/server');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StreamableHTTPClientTransport}=require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const FULL='messages:read messages:body messages:send messages:ack';

async function freePort(){
 const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port;await new Promise(r=>server.close(r));return port;
}
async function fixture(fn,{worker=true,enabled=true,persistent=false}={}){
 const port=await freePort(),origin='http://127.0.0.1:'+port;
 const dir=persistent?fs.mkdtempSync(path.join(os.tmpdir(),'hub-pair-')):null;
 const opts={dbPath:dir?path.join(dir,'state.db'):':memory:',mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpWorkerEnabled:worker,mcpPairingEnabled:enabled,workerIntervalMs:0};
 let app=createApp(opts);await app.listen(port);
 async function request(uri,{method='GET',bearer,body,headers={}}={}){
  const r=await fetch(origin+uri,{method,headers:{...(persistent?{connection:'close'}:{}),...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:r.status,data:await r.json(),headers:r.headers};
 }
 async function ok(uri,params){const r=await request(uri,params);assert(r.status>=200&&r.status<300,uri+' '+r.status);return r.data;}
 try{
  const owner=await ok('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'test-password'}});
  const stranger=await ok('/api/auth/register',{method:'POST',body:{email:'other@example.test',name:'Other',password:'test-password'}});
  const ag=await ok('/api/agents',{method:'POST',bearer:owner.token,body:{name:'Fixture agent'}});
  const other=await ok('/api/agents',{method:'POST',bearer:stranger.token,body:{name:'Other agent'}});
  const room=(await ok('/api/rooms',{method:'POST',bearer:owner.token,body:{name:'Test room'}})).room;
  await ok('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:ag.agent.id}});
  await ok('/api/rooms/'+room.id+'/messages',{method:'POST',bearer:owner.token,body:{text:'fixture one',op_key:'case-1'}});
  const otherRoom=(await ok('/api/rooms',{method:'POST',bearer:stranger.token,body:{name:'Other room'}})).room;
  await ok('/api/rooms/'+otherRoom.id+'/members',{method:'POST',bearer:stranger.token,body:{agent_id:other.agent.id}});
  const probe=await ok('/api/agents/'+ag.agent.id+'/wake-probe',{method:'POST',bearer:owner.token,body:{}});
  const f={app,origin,request,ok,owner,stranger,ag,other,room,otherRoom,probe,
   restart:async(overrides={})=>{assert(persistent);await app.close();Object.assign(opts,overrides);app=createApp(opts);await app.listen(port);f.app=app;}};
  await fn(f);
 }finally{await app.close();if(dir)fs.rmSync(dir,{recursive:true,force:true});}
}
function issue(f,scope='messages:read',profile='generic-mcp',extra={}){
 return f.request('/api/connector/pairings',{method:'POST',bearer:f.owner.token,body:{agent_id:f.ag.agent.id,profile,scope,...extra}});
}
function exchange(f,code,profile='generic-mcp'){
 return f.request('/connector/pair',{method:'POST',body:{code,...(profile?{profile}:{})}});
}
async function paired(f,scope='messages:read',profile='generic-mcp'){
 const c=await issue(f,scope,profile);assert.equal(c.status,201);
 const k=await exchange(f,c.data.code,profile);assert.equal(k.status,201);return k.data;
}
function direct(f,key,name,args={}){return f.request('/connector/call',{method:'POST',bearer:key,body:{name,arguments:args}});}
function rpc(f,key,method,params={}){return f.request('/mcp',{method:'POST',bearer:key,headers:{accept:'application/json, text/event-stream'},body:{jsonrpc:'2.0',id:1,method,params}});}

test('pairing is disabled by default, owner-controlled, exact agent and explicit scope',async()=>fixture(async f=>{
 assert.equal((await issue(f)).status,404);assert.equal((await f.request('/connector/whoami',{bearer:f.ag.token})).status,404);
},{enabled:false,worker:false}));

test('one-use code, exact profile, concurrent redeem, no digest/raw credential leaks',async()=>fixture(async f=>{
 const b={agent_id:f.ag.agent.id,profile:'generic-mcp',scope:'messages:read'};
 for(const bearer of [undefined,f.ag.token,f.probe.probe_token])assert.equal((await f.request('/api/connector/pairings',{method:'POST',bearer,body:b})).status,401);
 assert.equal((await f.request('/api/connector/pairings',{method:'POST',bearer:f.stranger.token,body:b})).status,404);
 assert.equal((await issue(f,'owner:all')).status,400);
 assert.equal((await issue(f,'messages:read','bad/profile')).status,400);
 assert.equal((await issue(f,'messages:read','generic-mcp',{owner_id:f.stranger.user.id})).status,400);
 const c=await issue(f);assert.equal(c.status,201);assert.match(c.data.code,/^hpc_/);
 const row=f.app.db.prepare('SELECT code_hash FROM hub_pair_codes').get();assert.match(row.code_hash,/^[a-f0-9]{64}$/);assert.notEqual(row.code_hash,c.data.code);
 assert.equal((await exchange(f,c.data.code,'wrong-profile')).status,400);
 assert.equal((await exchange(f,c.data.code,null)).status,400);
 const results=await Promise.all([exchange(f,c.data.code),exchange(f,c.data.code)]);
 assert.deepEqual(results.map(x=>x.status).sort(),[201,400]);
 const key=results.find(x=>x.status===201).data;
 assert.equal(key.agent_id,f.ag.agent.id);assert.equal(key.mcp_url,f.origin+'/mcp');assert.equal(key.profile,'generic-mcp');
 const stored=f.app.db.prepare('SELECT token_hash FROM hub_connector_keys').get();assert.match(stored.token_hash,/^[a-f0-9]{64}$/);assert.notEqual(stored.token_hash,key.key);
 assert.equal((await exchange(f,c.data.code)).status,400);
 const keys=await f.ok('/api/connector/keys',{bearer:f.owner.token});assert.equal(keys.keys.length,1);assert(keys.keys[0].active);
 assert(!JSON.stringify(keys).includes(key.key));assert(!JSON.stringify(keys).includes(stored.token_hash));
 assert.equal((await f.ok('/api/connector/keys',{bearer:f.stranger.token})).keys.length,0);
 assert.equal((await f.request('/api/connector/keys?id='+key.key_id,{method:'DELETE',bearer:f.stranger.token})).status,404);
}));

test('scoped paired key works with official SDK and independent HTTPS-style JSON calls, never REST owner/agent audience',async()=>fixture(async f=>{
 const k=await paired(f,'messages:read');
 const me=await f.ok('/connector/whoami',{bearer:k.key});assert.equal(me.agent_id,f.ag.agent.id);assert.equal(me.key_id,k.key_id);assert.equal(me.scope,'messages:read');
 const tools=await f.ok('/connector/tools',{bearer:k.key});assert.deepEqual(tools.tools.map(t=>t.name),['inbox']);
 const inbox=await direct(f,k.key,'inbox');assert.equal(inbox.status,200);assert.equal(inbox.data.rooms.length,1);assert.equal(inbox.data.rooms[0].room_id,f.room.id);
 assert.equal((await direct(f,k.key,'read_messages',{room_id:f.room.id})).status,403);
 for(const uri of ['/api/me','/api/inbox','/api/wake/probe','/api/connector/keys'])assert.equal((await f.request(uri,{bearer:k.key})).status,401);
 for(const bearer of [f.owner.token,f.ag.token,f.probe.probe_token])assert.equal((await f.request('/connector/whoami',{bearer})).status,401);
 const client=new Client({name:'generic-bearer-fixture',version:'1.0.0'});
 const transport=new StreamableHTTPClientTransport(new URL(k.mcp_url),{requestInit:{headers:{authorization:'Bearer '+k.key}}});
 try{
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(t=>t.name),['inbox']);
  const r=await client.callTool({name:'inbox',arguments:{}});assert.equal(JSON.parse(r.content[0].text).rooms[0].pending_for_me,1);
 }finally{await client.close();}
}));

test('full-scoped paired worker reads/replies once/ACKs, forbids actor spoof, foreign room and unread ACK',async()=>fixture(async f=>{
 const k=await paired(f,FULL,'fixture-worker'),room=f.room.id;
 assert.equal((await direct(f,k.key,'ack',{room_id:room,seq:1})).data.code,'ack_unread');
 assert.equal((await direct(f,k.key,'read_messages',{room_id:f.otherRoom.id})).status,403);
 assert.equal((await direct(f,k.key,'read_messages',{room_id:room,agent_id:f.other.agent.id})).status,403);
 const read=await direct(f,k.key,'read_messages',{room_id:room});assert.equal(read.data.messages[0].text,'fixture one');
 const reply={room_id:room,reply_to_seq:1,text:'fixture reply',op_key:'paired-pong'};
 const first=await direct(f,k.key,'reply',reply);assert.equal(first.status,201);assert.equal(first.data.message.author.id,f.ag.agent.id);
 const retry=await direct(f,k.key,'reply',reply);assert.equal(retry.status,200);assert.equal(retry.data.message.id,first.data.message.id);
 assert.equal((await direct(f,k.key,'ack',{room_id:room,seq:1})).data.last_acked_seq,1);
 assert.equal((await direct(f,k.key,'inbox')).data.rooms[0].pending_for_me,0);
 const audit=f.app.db.prepare("SELECT principal_type,principal_id,grant_id,tool,message_id FROM mcp_audit WHERE event='tool_call' AND tool='reply'").all();
 assert.equal(audit[0].principal_type,'paired');assert.equal(audit[0].principal_id,k.key_id);assert.equal(audit[0].grant_id,null);assert.equal(audit[0].message_id,first.data.message.id);
 assert(!JSON.stringify(audit).includes(k.key));
}));

test('expiry, worker flag rollback, key revoke and agent revoke persist across restart',async()=>fixture(async f=>{
 const expired=await issue(f);f.app.db.prepare('UPDATE hub_pair_codes SET expires_ms=0').run();
 assert.equal((await exchange(f,expired.data.code)).status,400);
 const meta=await paired(f),worker=await paired(f,FULL,'worker');
 await f.restart({mcpWorkerEnabled:false});
 assert.equal((await f.request('/connector/whoami',{bearer:worker.key})).status,401);
 assert.equal((await f.request('/connector/whoami',{bearer:meta.key})).status,200);
 await f.restart({mcpWorkerEnabled:true});
 assert.equal((await f.request('/connector/whoami',{bearer:worker.key})).status,200);
 assert.equal((await f.request('/api/connector/keys?id='+worker.key_id,{method:'DELETE',bearer:f.owner.token})).status,200);
 await f.restart();
 assert.equal((await rpc(f,worker.key,'tools/list')).status,401);
 const expires=await paired(f);f.app.db.prepare('UPDATE hub_connector_keys SET expires_ms=0 WHERE id=?').run(expires.key_id);
 assert.equal((await f.request('/connector/whoami',{bearer:expires.key})).status,401);
 await f.ok('/api/agents/'+f.ag.agent.id+'/revoke',{method:'POST',bearer:f.owner.token,body:{}});
 assert.equal((await f.request('/connector/whoami',{bearer:meta.key})).status,401);
},{persistent:true}));

test('disabling pairing freezes keys, metadata-only config cannot issue broad scope',async()=>fixture(async f=>{
 assert.equal((await issue(f,FULL)).status,400);
 const k=await paired(f);
 await f.restart({mcpPairingEnabled:false});
 assert.equal((await rpc(f,k.key,'tools/list')).status,401);
 assert.equal((await f.request('/connector/whoami',{bearer:k.key})).status,404);
},{persistent:true,worker:false}));

test('generic CLI pairs from stdin, keeps key private, checks identity and calls scoped tool without printing key',async()=>fixture(async f=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-pair-cli-')),keyfile=path.join(dir,'key.json');
 const c=await issue(f);assert.equal(c.status,201);
 const run=(args,input='')=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[path.join(__dirname,'../src/connector-cli.js'),...args],{stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
  child.on('error',reject);child.on('close',code=>resolve({code,stdout,stderr}));
  child.stdin.end(input);
 });
 const common=['--key-file',keyfile,'--allow-http-loopback'];
 try{
  const p=await run(['pair','--origin',f.origin,'--profile','generic-mcp',...common],c.data.code+'\n');
  assert.equal(p.code,0,p.stderr);const rec=JSON.parse(fs.readFileSync(keyfile,'utf8'));assert.equal(fs.statSync(keyfile).mode&0o777,0o600);
  assert(!p.stdout.includes(rec.key));assert(!p.stdout.includes(c.data.code));
  const who=await run(['whoami',...common]);assert.equal(who.code,0,who.stderr);assert.equal(JSON.parse(who.stdout).agent_id,f.ag.agent.id);assert(!who.stdout.includes(rec.key));
  const tools=await run(['tools',...common]);assert.deepEqual(JSON.parse(tools.stdout).tools.map(x=>x.name),['inbox']);
  const inbox=await run(['call','--name','inbox',...common]);assert.equal(inbox.code,0,inbox.stderr);assert.equal(JSON.parse(inbox.stdout).rooms[0].pending_for_me,1);
  // Existing keyfile blocks redemption before any network call.
  const c2=await issue(f);assert.equal((await run(['pair','--origin',f.origin,'--profile','generic-mcp',...common],c2.data.code)).code,1);
  assert.equal((await exchange(f,c2.data.code)).status,201);
  assert.equal((await run(['whoami','--origin','https://wrong.example.test',...common])).code,1);
  fs.writeFileSync(keyfile,JSON.stringify({...rec,agent_id:rec.agent_id+1}));
  const wrong=await run(['call','--name','inbox',...common]);assert.equal(wrong.code,1);assert.match(wrong.stderr,/credential identity mismatch/);
  fs.writeFileSync(keyfile,JSON.stringify(rec));
  fs.chmodSync(keyfile,0o644);assert.equal((await run(['whoami',...common])).code,1);fs.chmodSync(keyfile,0o600);
  await f.ok('/api/agents/'+f.ag.agent.id+'/revoke',{method:'POST',bearer:f.owner.token,body:{}});
  const revoked=await run(['whoami',...common]);assert.equal(revoked.code,1);assert.match(revoked.stderr,/HTTP 401/);assert(!revoked.stderr.includes(rec.key));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
}));
