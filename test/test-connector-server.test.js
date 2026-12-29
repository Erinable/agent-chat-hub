'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const http=require('node:http');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {createFixture,parseArgs}=require('../src/test-connector-server');

const origin='https://hub-fixture.example.test',host=new URL(origin).host,callback='https://client.example.test/callback';
async function request(f,path,{method='GET',body,form=false,bearer,requestHost=host,headers={}}={}){
 const raw=body===undefined?null:form?new URLSearchParams(body).toString():JSON.stringify(body);
 return new Promise((resolve,reject)=>{
  const req=http.request({host:'127.0.0.1',port:f.edgePort,path,method,headers:{host:requestHost,
    ...(raw===null?{}:{'content-type':form?'application/x-www-form-urlencoded':'application/json','content-length':Buffer.byteLength(raw)}),
    ...(bearer?{authorization:'Bearer '+bearer}:{}),...headers}},res=>{
    let d='';res.on('data',x=>d+=x);res.on('end',()=>{let json;try{json=JSON.parse(d);}catch{json=d;}resolve({status:res.statusCode,data:json,headers:res.headers});});
  });req.on('error',reject);req.end(raw??undefined);
 });
}
test('disposable read-only edge exposes only allowed routes, no REST writes, exact host and callback',async()=>{
 const f=await createFixture({origin,callback,ttlMs:60000});
 try{
  assert.equal(f.edge.address().address,'127.0.0.1');
  assert.equal((await request(f,'/health',{requestHost:'bad.example.test'})).status,403);
  assert.equal((await request(f,'/health')).status,200);
  for(const path of ['/api/auth/register','/api/rooms','/api/mcp/grants','/api/wake/probe','/'])assert.equal((await request(f,path,{method:'POST',body:{}})).status,404);
  assert.equal((await request(f,'/api/agents',{method:'POST',body:{name:'should-not-exist'}})).status,404);
  assert.equal((await request(f,'/oauth/register',{method:'POST',body:{redirect_uris:['https://evil.example.test/callback']}})).status,400);
  assert.equal((await request(f,'/oauth/register',{method:'POST',body:{redirect_uris:[callback],scope:'messages:send'}})).status,400);
  const huge=await request(f,'/api/auth/login',{method:'POST',body:{password:'x'.repeat(70000)}});assert.equal(huge.status,413);
  const auth=await request(f,'/mcp',{method:'POST',body:{jsonrpc:'2.0',id:1,method:'tools/list'}});assert.equal(auth.status,401);assert.match(auth.headers['www-authenticate'],/resource_metadata=/);
  assert.equal((await request(f,'/.well-known/oauth-authorization-server')).data.issuer,origin);
 }finally{await f.close();}
});
test('synthetic fixture performs explicit DCR/PKCE/consent and tracks scoped inbox evidence',async()=>{
 const f=await createFixture({origin,callback,ttlMs:60000});
 try{
  const d=(await request(f,'/oauth/register',{method:'POST',body:{client_name:'test',redirect_uris:[callback],token_endpoint_auth_method:'none'}}));assert.equal(d.status,201);
  const v=crypto.randomBytes(48).toString('base64url'),ch=crypto.createHash('sha256').update(v).digest('base64url');
  const q=new URLSearchParams({client_id:d.data.client_id,redirect_uri:callback,response_type:'code',code_challenge:ch,code_challenge_method:'S256',resource:origin+'/mcp',scope:'messages:read',state:'case'});
  const page=await request(f,'/oauth/authorize?'+q);assert.equal(page.status,200);
  const id=page.data.match(/const id="(mcq_[A-Za-z0-9_-]+)"/)[1];
  const login=await request(f,'/api/auth/login',{method:'POST',body:f.owner});assert.equal(login.status,200);
  assert.equal((await request(f,'/api/agents',{bearer:login.data.token})).data.agents.length,1);
  const consent=await request(f,'/oauth/consent',{method:'POST',bearer:login.data.token,body:{request_id:id,agent_id:f.agentId}});assert.equal(consent.status,200);
  const red=new URL(consent.data.redirect);assert.equal(red.searchParams.get('state'),'case');assert.equal(red.searchParams.get('iss'),origin);
  const t=await request(f,'/oauth/token',{method:'POST',form:true,body:{client_id:d.data.client_id,grant_type:'authorization_code',code:red.searchParams.get('code'),code_verifier:v,redirect_uri:callback,resource:origin+'/mcp'}});assert.equal(t.status,200);
  const rpc=async(method,params={})=>request(f,'/mcp',{method:'POST',bearer:t.data.access_token,headers:{accept:'application/json, text/event-stream'},body:{jsonrpc:'2.0',method,id:1,params}});
  assert.deepEqual((await rpc('tools/list')).data.result.tools.map(x=>x.name),['inbox']);
  const result=await rpc('tools/call',{name:'inbox',arguments:{}});const rooms=JSON.parse(result.data.result.content[0].text).rooms;
  assert.equal(rooms[0].room_id,f.roomId);assert.equal(rooms[0].pending_for_me,1);
  assert.equal(f.evidence().grant_count,1);assert.equal(f.evidence().inbox_calls,1);assert(!JSON.stringify(f.evidence()).includes(f.owner.password));
  assert.equal((await request(f,'/api/rooms/'+f.roomId+'/messages',{bearer:login.data.token})).status,404);
  assert.equal((await rpc('tools/call',{name:'reply',arguments:{}})).data.error.code,-32602);
 }finally{await f.close();}
});
test('test edge login rate limit',async()=>{
 const f=await createFixture({origin,callback,ttlMs:60000});
 try{
  for(let i=0;i<8;i++)assert.equal((await request(f,'/api/auth/login',{method:'POST',body:{email:f.owner.email,password:'wrong'}})).status,401);
  assert.equal((await request(f,'/api/auth/login',{method:'POST',body:{email:f.owner.email,password:'wrong'}})).status,429);
 }finally{await f.close();}
});
test('fixture expiry closes listener independently of login workload',async()=>{
 const f=await createFixture({origin,callback,ttlMs:1000});
 let timeout;
 try{
  if(f.edge.listening)await Promise.race([
    new Promise(r=>f.edge.once('close',r)),
    new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('expiry did not close listener')),10000);})
  ]);
  assert.equal(f.edge.listening,false);
 }finally{clearTimeout(timeout);await f.close();}
});
test('CLI refuses duplicate options, missing credentials output path and non-loopback public exposure config',async()=>{
 assert.throws(()=>parseArgs(['--origin',origin]),/required/);
 assert.throws(()=>parseArgs(['--origin',origin,'--origin',origin]),/invalid/);
 await assert.rejects(()=>createFixture({origin:'http://hub.example.test',callback}),/HTTPS/);
});

test('CLI writes private one-use local receipt, prints only redacted evidence, cleans up on signal',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-connector-cli-')),receipt=path.join(dir,'private.json');
 const child=spawn(process.execPath,[path.join(__dirname,'../src/test-connector-server.js'),'--origin',origin,'--callback',callback,'--receipt-file',receipt,'--ttl-minutes','1'],{stdio:['ignore','pipe','pipe']});
 let out='',err='',password;
 try{
  const exited=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
  child.stdout.on('data',c=>{
    out+=c;
    if(!password&&out.includes('fixture_ready')&&fs.existsSync(receipt)){
      const file=JSON.parse(fs.readFileSync(receipt,'utf8'));password=file.owner.password;
      assert.equal(fs.statSync(receipt).mode&0o777,0o600);
      child.kill('SIGTERM');
    }
  });
  child.stderr.on('data',c=>err+=c);
  assert.equal(await exited,0,err);assert(password);
  assert.match(out,/fixture_ready/);assert.match(out,/fixture_evidence/);assert(!out.includes(password));assert(!fs.existsSync(receipt));
 }finally{if(child.exitCode===null)child.kill('SIGTERM');fs.rmSync(dir,{recursive:true,force:true});}
});
