'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {createApp}=require('../src/server'),{createBridge}=require('../src/stdio-connector');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const FULL='messages:read messages:body messages:send messages:ack';
async function getPort(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
async function fixture(fn){
 const port=await getPort(),origin='http://127.0.0.1:'+port,dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-stdio-'));
 const app=createApp({dbPath:':memory:',workerIntervalMs:0,mcpOrigin:origin,mcpAllowHttpLoopback:true,mcpPairingEnabled:true,mcpWorkerEnabled:true,mcpEventsEnabled:false,mcpModernEnabled:false});
 await new Promise(r=>app.server.listen(port,'127.0.0.1',r));
 async function req(uri,{method='GET',bearer,body}={}){
  const r=await fetch(origin+uri,{method,headers:{connection:'close',...(bearer?{authorization:'Bearer '+bearer}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await r.json();assert(r.ok,uri+' '+r.status+' '+JSON.stringify(data));return data;
 }
 try{
  const owner=await req('/api/auth/register',{method:'POST',body:{email:'owner@example.test',name:'Owner',password:'fixture-password'}});
  const agent=await req('/api/agents',{method:'POST',bearer:owner.token,body:{name:'Fixture'}});
  const room=(await req('/api/rooms',{method:'POST',bearer:owner.token,body:{name:'Room'}})).room;
  await req('/api/rooms/'+room.id+'/members',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id}});
  await req('/api/rooms/'+room.id+'/messages',{method:'POST',bearer:owner.token,body:{text:'fixture owner message',op_key:'fixture'}});
  async function paired(scope,name){
   const c=await req('/api/connector/pairings',{method:'POST',bearer:owner.token,body:{agent_id:agent.agent.id,profile:name,scope}});
   const k=await req('/connector/pair',{method:'POST',body:{code:c.code,profile:c.profile}}),file=path.join(dir,name+'.json');
   fs.writeFileSync(file,JSON.stringify({origin,key:k.key,key_id:k.key_id,agent_id:k.agent_id,profile:k.profile,scope:k.scope,expires_at:k.expires_at}),{mode:0o600});
   return {k,file};
  }
  async function client(file){
   const transport=new StdioClientTransport({command:process.execPath,args:[path.join(__dirname,'../src/stdio-connector.js'),'--key-file',file,'--allow-http-loopback'],stderr:'pipe'});
   const c=new Client({name:'official-sdk-stdio-fixture',version:'1.0.0'});
   let stderr='';transport.stderr?.on('data',d=>stderr+=d);
   try{await c.connect(transport);}catch(e){await c.close().catch(()=>{});throw e;}
   return {c,stderr:()=>stderr};
  }
  await fn({app,origin,dir,owner,agent,room,req,paired,client});
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
}
test('official SDK stdio transport reaches scoped Hub tools, reply original sequence and ACK',async()=>fixture(async f=>{
 const {k,file}=await f.paired(FULL,'stdio-worker'),{c,stderr}=await f.client(file);
 try{
  assert.deepEqual((await c.listTools()).tools.map(t=>t.name),['inbox','read_messages','reply','ack']);
  const read=await c.callTool({name:'read_messages',arguments:{room_id:f.room.id}});
  const data=JSON.parse(read.content[0].text);assert.equal(data.messages[0].text,'fixture owner message');assert(data.messages[0].addressed_to_me);
  const reply={room_id:f.room.id,reply_to_seq:1,text:'fixture reply',op_key:'stdio-pong'};
  const first=JSON.parse((await c.callTool({name:'reply',arguments:reply})).content[0].text);
  const duplicate=JSON.parse((await c.callTool({name:'reply',arguments:reply})).content[0].text);
  assert.equal(first.message.id,duplicate.message.id);assert.equal(first.message.author.id,f.agent.agent.id);
  const ack=JSON.parse((await c.callTool({name:'ack',arguments:{room_id:f.room.id,seq:1}})).content[0].text);assert.equal(ack.last_acked_seq,1);
  const inbox=JSON.parse((await c.callTool({name:'inbox',arguments:{}})).content[0].text);
  assert.equal(inbox.rooms[0].pending_for_me,0);assert(!stderr().includes(k.key));
 }finally{await c.close();}
}));
test('read-only stdio catalog, scope denial, revocation and local identity mismatch fail closed',async()=>fixture(async f=>{
 const {k,file}=await f.paired('messages:read','stdio-meta'),{c}=await f.client(file);
 try{
  assert.deepEqual((await c.listTools()).tools.map(t=>t.name),['inbox']);
  assert.equal((await c.callTool({name:'read_messages',arguments:{room_id:f.room.id}})).isError,true);
  await f.req('/api/connector/keys?id='+k.key_id,{method:'DELETE',bearer:f.owner.token});
  assert.equal((await c.callTool({name:'inbox',arguments:{}})).isError,true);
  await assert.rejects(c.listTools(),/Hub tool discovery failed/);
 }finally{await c.close();}
 const next=await f.paired('messages:read','stdio-identity'),record=JSON.parse(fs.readFileSync(next.file,'utf8'));record.agent_id++;
 fs.writeFileSync(next.file,JSON.stringify(record));
 await assert.rejects(f.client(next.file),/Hub connector authentication failed/);
}));
test('bridge protocol surface denies pre-init calls and never advertises events or returns credentials',async()=>{
 let calls=0;
 const handle=createBridge({identity:async()=>({}),tools:async()=>({tools:[]}),call:async()=>{calls++;return {};}});
 const rpc=(method,params={})=>handle({jsonrpc:'2.0',id:1,method,params});
 assert.equal((await rpc('tools/call',{name:'inbox',arguments:{}})).error.code,-32600);
 const init=await rpc('initialize',{protocolVersion:'2025-11-25'});assert.deepEqual(init.result.capabilities,{tools:{}});
 assert.equal((await rpc('events/list')).error.code,-32601);assert.equal((await rpc('server/discover')).error.code,-32601);
 assert.equal((await handle({jsonrpc:'2.0',method:'notifications/initialized'})),null);
 assert.equal((await rpc('tools/call',{name:'inbox',arguments:[]})).error.code,-32602);assert.equal(calls,0);
});
