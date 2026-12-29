'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {CallbackError,signingKey,storageKey,parseDestination,pinDestination,encodeSigned,verifyCallback,seal,unseal}=require('../src/mcp-event-transport');
const secret='whsec_'+Buffer.alloc(32,7).toString('base64');
const url='https://callback.example.test/events?opaque=fixture';
test('strict Standard Webhooks and encryption key encoding',()=>{
 assert.equal(signingKey(secret).length,32);
 for(const x of ['bad',secret+'=',secret.slice(0,-1),'whsec_'+Buffer.alloc(23).toString('base64'),'whsec_'+Buffer.alloc(65).toString('base64')])assert.equal(signingKey(x),null);
 assert.equal(storageKey(Buffer.alloc(32,1).toString('base64')).length,32);
 assert.throws(()=>storageKey('not-a-key'),/MCP_EVENT_KEY/);
});
test('signed exact UTF-8 bytes and Unix seconds agree with independent HMAC',()=>{
 const msg={eventId:'evt_1',name:'hub.inbox.pending',data:{agent_id:1,generation:2,note:'例'}};
 const {body,headers}=encodeSigned({subscriptionId:'sub_1',eventId:msg.eventId,secret,payload:msg,now:1700000000123});
 assert.equal(headers['webhook-id'],msg.eventId);
 assert.equal(headers['webhook-timestamp'],'1700000000');
 const expected=crypto.createHmac('sha256',Buffer.alloc(32,7)).update(Buffer.concat([Buffer.from('evt_1.1700000000.'),body])).digest('base64');
 assert.equal(headers['webhook-signature'],'v1,'+expected);
 assert.equal(headers['X-MCP-Subscription-Id'],'sub_1');assert.deepEqual(JSON.parse(body),msg);
});
test('HTTPS only, rejects userinfo, fragment, alternate port, private or mixed DNS',async()=>{
 for(const bad of ['http://example.test','https://a:b@example.test','https://example.test/#x','https://example.test:8443','https://127.0.0.1','https://[::1]','https://169.254.169.254'])assert.throws(()=>parseDestination(bad),e=>e.reason==='blocked_destination');
 const fake=async(host,opts)=>{assert.equal(host,'callback.example.test');assert.equal(opts.all,true);return [{address:'1.1.1.1',family:4},{address:'8.8.8.8',family:4}]};
 const pinned=await pinDestination(url,fake);assert.equal(pinned.pinned.address,'1.1.1.1');assert.equal(pinned.u.hostname,'callback.example.test');
 await assert.rejects(pinDestination(url,async()=>[{address:'1.1.1.1',family:4},{address:'127.0.0.1',family:4}]),e=>e.reason==='blocked_destination');
 await assert.rejects(pinDestination(url,async()=>[]),e=>e.reason==='blocked_destination');
});
test('callback challenge signed, constant-time echo, fresh ID; categorize wrong echo/redirect/failure',async()=>{
 const seen=[];
 const transport=async(u,b,h,opts)=>{assert.equal(u,url);assert(opts.readChallenge);const p=JSON.parse(b);assert.equal(p.type,'verification');seen.push([p.challenge,h['webhook-id']]);return {status:200,body:JSON.stringify({challenge:p.challenge})}};
 await verifyCallback({id:'sub_1',url,secret,transport});await verifyCallback({id:'sub_1',url,secret,transport});
 assert.notEqual(seen[0][0],seen[1][0]);assert.notEqual(seen[0][1],seen[1][1]);
 for(const status of [200,302,500])await assert.rejects(verifyCallback({id:'sub_1',url,secret,transport:async()=>({status,body:'{"challenge":"wrong"}'})}),e=>e.reason==='challenge_failed');
 await assert.rejects(verifyCallback({id:'sub_1',url,secret,transport:async()=>{throw new CallbackError('timeout')}}),e=>e.reason==='timeout');
 await assert.rejects(verifyCallback({id:'sub_1',url,secret,transport:async()=>{throw Error('sensitive raw diagnostic')}}),e=>e.reason==='transport_error'&&!e.message.includes('sensitive'));
});
test('AES-GCM ciphertext does not reveal destination or secret and is bound to subscription id',()=>{
 const key=Buffer.alloc(32,2),info={url,secret};
 const encrypted=seal(key,'sub_1',info);assert(!encrypted.includes(secret));assert(!encrypted.includes(url));
 assert.deepEqual(unseal(key,'sub_1',encrypted),info);
 assert.throws(()=>unseal(key,'sub_2',encrypted),e=>e.reason==='transport_error');
 const tampered=Buffer.from(encrypted,'base64');tampered[40]^=1;
 assert.throws(()=>unseal(key,'sub_1',tampered.toString('base64')),e=>e.reason==='transport_error');
});

test('real local certificate-validated HTTPS request, signed exact bytes and no redirect',()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-events-tls-'));
 try{
  const key=path.join(dir,'key.pem'),cert=path.join(dir,'cert.pem');
  const gen=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],{encoding:'utf8'});
  assert.equal(gen.status,0,'fixture certificate generation failed');
  // Pin to loopback for this isolated child only, while preserving the
  // 'localhost' HTTPS hostname and normal certificate chain verification.
  const code=`
   const assert=require('node:assert/strict'),https=require('node:https'),fs=require('node:fs'),crypto=require('node:crypto');
   const {createHttpsPoster,verifyCallback,CallbackError}=require(${JSON.stringify(require.resolve('../src/mcp-event-transport'))});
   const secret=${JSON.stringify(secret)};
   (async()=>{
    let hits=0,redirectTarget=0;
    const server=https.createServer({key:fs.readFileSync(process.env.FIX_KEY),cert:fs.readFileSync(process.env.FIX_CERT)},async(req,res)=>{
     const chunks=[];for await(const c of req)chunks.push(c);const body=Buffer.concat(chunks);
     const sig='v1,'+crypto.createHmac('sha256',Buffer.alloc(32,7)).update(req.headers['webhook-id']+'.'+req.headers['webhook-timestamp']+'.').update(body).digest('base64');
     assert.equal(req.headers['webhook-signature'],sig);assert.equal(req.headers['x-mcp-subscription-id'],'sub_tls');
     if(req.url==='/redirect'){res.writeHead(302,{location:'/target'});res.end();return;}
     if(req.url==='/target'){redirectTarget++;res.end();return;}
     hits++;res.end(JSON.stringify({challenge:JSON.parse(body).challenge}));
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    try{
     const origin='https://localhost:'+server.address().port;
     const transport=createHttpsPoster(async url=>({u:new URL(url),pinned:{address:'127.0.0.1',family:4}}));
     await verifyCallback({id:'sub_tls',url:origin+'/verify',secret,transport});
     await assert.rejects(verifyCallback({id:'sub_tls',url:origin+'/redirect',secret,transport}),e=>e.reason==='challenge_failed');
     await assert.rejects(verifyCallback({id:'sub_tls',url:origin.replace('localhost','127.0.0.1')+'/verify',secret,transport}),e=>e.reason==='transport_error');
     assert.equal(hits,1);assert.equal(redirectTarget,0);
     console.log('local HTTPS verified');
    }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
   })().catch(e=>{console.error(e.name,e.message);process.exitCode=1;});
  `;
  const env={...process.env,FIX_KEY:key,FIX_CERT:cert,NODE_EXTRA_CA_CERTS:cert};delete env.NODE_TEST_CONTEXT;
  const result=spawnSync(process.execPath,['-e',code],{env,encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  assert.match(result.stdout,/local HTTPS verified/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
