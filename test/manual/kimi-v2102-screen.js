'use strict';
// Opt-in offline actual CLI screen, never installs or contacts a model/account.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),http=require('node:http'),assert=require('node:assert/strict'),{spawn,spawnSync}=require('node:child_process');
const {runKimi}=require('../../src/adapters/kimi-v2-acp');
const INTEGRITY='OWtJT5dMPNSmQCFxNQhnKPExOuODQ+onWb1o8WVbELK8rNCh/RhIotyr3EiFTVc065seulUAlpCoXqxviQ6PpA==';
const INPUT={agent_id:2,message:{id:4,room_id:1,seq:3,text:'synthetic fixture',addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}};
async function screen(entry,keyFile,finish){
 let calls=0,inventory,invalid=false;
 const server=http.createServer(async(req,res)=>{
  try{const chunks=[];let bytes=0;for await(const b of req){bytes+=b.length;if(bytes>1024*1024)throw Error();chunks.push(b);}
   const body=JSON.parse(Buffer.concat(chunks)),tools=body.tools??[];calls++;inventory=tools.map(t=>t.function?.name);
   const nonce=JSON.stringify(body.messages).match(/Correlation: ([a-f0-9-]{36})\./)?.[1];
   assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');assert.equal(body.model,'gpt-fixture');assert.equal(body.stream,true);assert.deepEqual(inventory,[]);assert(nonce);
   const reply=JSON.stringify({correlation:nonce,reply:'fixture reply'});
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   const event=(delta,reason=null)=>res.write('data: '+JSON.stringify({id:'chatcmpl_fixture',object:'chat.completion.chunk',created:1,model:'gpt-fixture',choices:[{index:0,delta,finish_reason:reason}]})+'\n\n');
   event({role:'assistant'});event({content:reply});if(finish!=='missing')event({},finish);res.end('data: [DONE]\n\n');
  }catch{invalid=true;res.writeHead(400);res.end('{"error":{"message":"fixture rejects route/model/tools/nonce"}}');}
 });
 await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});
 try{
  const options={allowProvider:true,model:'gpt-fixture',keyFile,timeoutMs:10000,mockBase:'http://127.0.0.1:'+server.address().port+'/v1',spawnImpl:(b,a,o)=>spawn(process.execPath,[entry,...a],o)};
  let result,code;try{result=await runKimi(INPUT,options);}catch(e){code=e.code;}
  assert(!invalid);assert.equal(calls,1);assert.deepEqual(inventory,[]);
  if(finish==='stop')assert.deepEqual(result,{kind:'reply',text:'fixture reply'});else{
   assert.equal(result,undefined);if(finish==='length')assert.equal(code,'kimi_provider_terminal_unverified');else assert(['kimi_invalid_terminal','kimi_session_or_journal_failed'].includes(code));
  }
  console.log(JSON.stringify({finish,calls,tools:inventory,accepted:!!result,...(code?{code}:{})}));
 }finally{await new Promise(r=>server.close(r));}
}
(async()=>{
 const a=process.argv.slice(2);assert.equal(a.length,3);assert.equal(a[0],'--tarball');assert.equal(a[2],'--offline-mock');const archive=fs.realpathSync(a[1]),st=fs.statSync(archive);assert(st.isFile()&&st.size<100*1024*1024);
 assert.equal(crypto.createHash('sha512').update(fs.readFileSync(archive)).digest('base64'),INTEGRITY);
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-kimi-screen-'));
 try{
  const run=spawnSync('tar',['-xzf',archive,'-C',root],{stdio:'ignore',shell:false,timeout:30000});assert.equal(run.status,0);
  const entry=path.join(root,'package','dist','main.mjs'),meta=JSON.parse(fs.readFileSync(path.join(root,'package','package.json'),'utf8'));assert.equal(meta.name,'@moonshot-ai/kimi-code');assert.equal(meta.version,'2.10.2');
  const key=path.join(root,'fixture-key');fs.writeFileSync(key,'synthetic-not-a-real-key',{mode:0o600});
  for(const reason of ['stop','length','content_filter','missing'])await screen(entry,key,reason);
  console.log('PASS: actual pinned ACP + wire journal gate 4/4, no external model.');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
})().catch(()=>{console.error('offline Kimi screen failed');process.exitCode=1;});
