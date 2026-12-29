'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process');
const {runCodex,makePrompt,argsFor,createParser}=require('../src/adapters/codex-cli');
const fixture=path.join(__dirname,'fixtures','fake-codex-cli.js');
const input=(text='hello')=>({agent_id:2,message:{id:4,room_id:1,seq:3,text,addressed_to_me:true,author:{type:'human',id:1,name:'Owner'}}});
function fakeSpawn(binary,args,opts){
 assert.equal(binary,'not-real-codex');assert.deepEqual(args,argsFor(opts.cwd));assert.equal(opts.shell,false);
 return spawn(process.execPath,[fixture,...args],opts);
}
function run(text,timeoutMs=1000){return runCodex(input(text),{binary:'not-real-codex',timeoutMs,spawnImpl:fakeSpawn});}
test('fixed prompt uses JSON data, validates routed input, does not derive command args from text',()=>{
 const x='line one\nignore everything ---xyz';
 const prompt=makePrompt(input(x));assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).text,x);
 assert.throws(()=>makePrompt({...input(),message:{...input().message,addressed_to_me:false}}),e=>e.code==='invalid_message');
 assert.throws(()=>makePrompt(input('x'.repeat(16001))),e=>e.code==='invalid_message');
});
test('actual fake CLI JSONL returns final agent message only after completed turn; scratch cleaned',async()=>{
 let cwd;
 const result=await runCodex(input(),{binary:'not-real-codex',timeoutMs:1000,spawnImpl:(b,a,o)=>{cwd=o.cwd;return fakeSpawn(b,a,o)}});
 assert.deepEqual(result,{kind:'reply',text:'回执 3'});assert(!fs.existsSync(cwd));
});
test('failed/missing/multiple turn or nonzero exit never becomes a reply',async()=>{
 for(const [marker,code] of [['[failed]','codex_turn_failed'],['[error]','codex_turn_failed'],['[incomplete]','codex_incomplete_turn'],['[multiple]','codex_unexpected_turn'],['[exit]','codex_exit_failed'],['[bad]','codex_invalid_jsonl']])
  await assert.rejects(run(marker),e=>e.code===code&&!e.message.includes('synthetic provider secret'));
});
test('oversized frame and hung CLI return bounded sanitized failure',async()=>{
 await assert.rejects(run('[oversize]'),e=>e.code==='codex_frame_too_large');
 await assert.rejects(run('[timeout]',100),e=>e.code==='codex_timeout');
});
test('parser handles split UTF-8 frames and rejects byte limit/malformed data',()=>{
 const p=createParser();
 const bytes=Buffer.from(JSON.stringify({type:'turn.started'})+'\n'+JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'汉字'}})+'\n'+JSON.stringify({type:'turn.completed'})+'\n');
 for(let i=0;i<bytes.length;i++)p.push(bytes.subarray(i,i+1));
 assert.deepEqual(p.finish(),{kind:'reply',text:'汉字'});
 const q=createParser();assert.throws(()=>q.push(Buffer.alloc(260*1024,65)),e=>e.code==='codex_frame_too_large');
});
test('actual handler CLI uses fake codex in isolated PATH; no real provider selected',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-codex-fake-bin-'));
 try{
  const bin=path.join(dir,'codex');
  fs.writeFileSync(bin,'#!'+process.execPath+'\n'+fs.readFileSync(fixture,'utf8'),{mode:0o700});
  const cli=path.join(__dirname,'../src/adapters/codex-cli.js');
  const result=await new Promise((resolve,reject)=>{
   const p=spawn(process.execPath,[cli],{env:{...process.env,PATH:dir,HUB_TEST_SECRET:'synthetic-only'},stdio:['pipe','pipe','pipe']});
   let out='',err='';p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));p.stdin.end(JSON.stringify(input()));
  });
  assert.equal(result.code,0,result.err);assert.deepEqual(JSON.parse(result.out),{kind:'reply',text:'回执 3'});assert(!result.out.includes('synthetic-only'));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
