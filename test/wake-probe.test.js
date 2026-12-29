'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createApp}=require('../src/server');

async function fixture(fn,budget={},wakeWaitEnabled=false) {
  const dir=mkdtempSync(join(tmpdir(),'wake-probe-')),dbPath=join(dir,'state.db');
  let app,base;
  async function restart(){if(app)await app.close();app=createApp({dbPath,workerIntervalMs:0,budget,wakeWaitEnabled});base='http://127.0.0.1:'+await app.listen(0);}
  async function api(method,path,token,body){
    const r=await fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:r.status,json:await r.json(),cache:r.headers.get('cache-control')};
  }
  const post=(path,token,body)=>api('POST',path,token,body);
  const get=(path,token)=>api('GET',path,token);
  async function reg(name){return (await post('/api/auth/register',null,{email:name+'@example.test',name,password:'fixture1'})).json;}
  try{
    await restart();const owner=await reg('owner'),other=await reg('other');
    async function agent(name,who=owner){return (await post('/api/agents',who.token,{name})).json;}
    async function room(name,agents=[]){let r=(await post('/api/rooms',owner.token,{name})).json.room;for(const a of agents)assert.equal((await post('/api/rooms/'+r.id+'/members',owner.token,{agent_id:a.agent.id})).status,201);return r;}
    const path=r=>'/api/rooms/'+r.id;
    const msg=(r,token,key,mentions,reply_to)=>post(path(r)+'/messages',token,{text:key,op_key:key,mentions,reply_to});
    const ack=(r,a,seq)=>post(path(r)+'/ack',a.token,{seq});
    const pause=(r,paused)=>post(path(r)+'/pause',owner.token,{paused});
    const manage=a=>'/api/agents/'+a.agent.id+'/wake-probe';
    const rotate=async a=>{const res=await post(manage(a),owner.token,{});assert.equal(res.status,201);assert.equal(res.cache,'no-store');return res.json.probe_token;};
    const probe=async token=>{const r=await get('/api/wake/probe',token);assert.equal(r.status,200);assert.equal(r.cache,'no-store');assert.deepEqual(Object.keys(r.json).sort(),['generation','pending_count']);return r.json;};
    const wait=async(token,after,ms=2000,signal)=>{const r=await fetch(base+`/api/wake/wait?after=${after}&wait_ms=${ms}`,{headers:{authorization:"Bearer "+token},signal});return {status:r.status,json:await r.json(),cache:r.headers.get("cache-control")};};
    const waiting=()=>app.pendingWakeWaits();
    await fn({api,post,get,owner,other,agent,room,path,msg,ack,pause,manage,rotate,probe,restart,wait,waiting,dbPath,db:()=>app.db});
  }finally{if(app)await app.close();rmSync(dir,{recursive:true,force:true});}
}

test('probe credential scope, hash at rest, owner-only rotation and revocation',async()=>{
  await fixture(async({api,post,get,owner,other,agent,room,manage,rotate,probe,db})=>{
    const a=await agent('A'),b=await agent('B',other);
    const r=await room('private',[a]);
    assert.equal((await post(manage(a),other.token,{})).status,404);
    assert.equal((await post(manage(a),a.token,{})).status,403);
    assert.equal((await post(manage(b),owner.token,{})).status,404);
    const token=await rotate(a);
    assert.match(token,/^wkp_[A-Za-z0-9_-]{43}$/);
    assert.equal(db().prepare('SELECT length(token_hash) n FROM agent_wake_probes').get().n,64);
    assert.equal(db().prepare('SELECT count(*) n FROM agent_wake_probes WHERE token_hash=?').get(token).n,0);
    assert.deepEqual(await probe(token),{pending_count:0,generation:1});
    for(const bad of [null,owner.token,a.token,'wkp_bad']){
      const r0=await get('/api/wake/probe',bad);assert.equal(r0.status,401);assert.equal(r0.cache,'no-store');
    }
    assert.equal((await get('/api/wake/probe?token='+token,null)).status,401);
    assert.equal((await get('/api/inbox',token)).status,401);
    assert.equal((await get('/api/rooms/'+r.id+'/messages',token)).status,401);
    assert.equal((await post('/api/wake/probe',token,{})).status,405);
    assert.equal((await post('/api/rooms/'+r.id+'/messages',token,{text:'bad',op_key:'bad'})).status,401);
    const next=await rotate(a);assert.notEqual(next,token);
    assert.equal((await get('/api/wake/probe',token)).status,401);
    assert.equal((await probe(next)).generation,2);
    assert.equal((await api('DELETE',manage(a),other.token)).status,404);
    assert.equal((await api('DELETE',manage(a),owner.token)).status,200);
    assert.equal((await get('/api/wake/probe',next)).status,401);
    const final=await rotate(a);
    assert.equal((await post('/api/agents/'+a.agent.id+'/revoke',owner.token,{})).status,200);
    assert.equal((await get('/api/wake/probe',final)).status,401);
  });
});

test('monotonic per-agent generation across rooms, frozen recipients, ACK and idempotency',async()=>{
  await fixture(async({owner,agent,room,msg,ack,rotate,probe,post,path,get})=>{
    const a=await agent('A'),b=await agent('B'),c=await agent('C'),r1=await room('one',[a,b]),r2=await room('two',[a]);
    const at=await rotate(a),bt=await rotate(b),ct=await rotate(c);
    assert.equal((await msg(r1,owner.token,'first')).status,201);
    assert.deepEqual(await probe(at),{pending_count:1,generation:2});
    assert.deepEqual(await probe(bt),{pending_count:1,generation:2});
    assert.equal((await msg(r1,owner.token,'first')).json.deduplicated,true);
    assert.deepEqual(await probe(at),{pending_count:1,generation:2});
    await post(path(r1)+'/members',owner.token,{agent_id:c.agent.id});
    assert.deepEqual(await probe(ct),{pending_count:0,generation:1});
    await msg(r2,owner.token,'second');
    assert.deepEqual(await probe(at),{pending_count:2,generation:3});
    await msg(r1,owner.token,'human-only',['human:'+owner.user.id]);
    assert.deepEqual(await probe(at),{pending_count:2,generation:3});
    await get(path(r1)+'/messages?after=0',a.token);
    assert.deepEqual(await probe(at),{pending_count:2,generation:3});
    await ack(r1,a,1);
    assert.deepEqual(await probe(at),{pending_count:1,generation:3});
    await ack(r2,a,1);
    assert.deepEqual(await probe(at),{pending_count:0,generation:3});
    const inbox=(await get('/api/inbox',b.token)).json.rooms;
    assert.equal((await probe(bt)).pending_count,inbox.reduce((s,x)=>s+x.pending_for_me,0));
  });
});

test('pause excludes buffered tasks; resume signals existing pending exactly once, restart persists',async()=>{
  await fixture(async({owner,agent,room,msg,ack,pause,rotate,probe,restart})=>{
    const a=await agent('A'),r1=await room('one',[a]),r2=await room('two',[a]),t=await rotate(a);
    await msg(r1,owner.token,'first'); await msg(r2,owner.token,'other');
    assert.deepEqual(await probe(t),{pending_count:2,generation:3});
    await pause(r1,true);
    await msg(r1,owner.token,'buffer');
    assert.deepEqual(await probe(t),{pending_count:1,generation:3});
    await restart();
    assert.deepEqual(await probe(t),{pending_count:1,generation:3});
    await pause(r1,false);
    assert.deepEqual(await probe(t),{pending_count:3,generation:4});
    await pause(r1,false);
    assert.deepEqual(await probe(t),{pending_count:3,generation:4});
    await ack(r1,a,2);await ack(r2,a,1);
    await pause(r1,true);await pause(r1,false);
    assert.deepEqual(await probe(t),{pending_count:0,generation:4});
  });
});

test('budget rejected new post does not signal; legacy fallback and late join remain consistent',async()=>{
  await fixture(async({owner,agent,room,msg,rotate,probe,db,path,post,get})=>{
    const a=await agent('A'),b=await agent('B'),r=await room('room',[a]);
    const at=await rotate(a),bt=await rotate(b);
    await msg(r,owner.token,'legacy');
    const rejected=await msg(r,owner.token,'over');
    assert.equal(rejected.status,429);
    assert.deepEqual(await probe(at),{pending_count:1,generation:2});
    // Emulate a D1 legacy outbox event without a frozen target array.
    db().prepare("UPDATE outbox SET payload=json_remove(payload,'$.target_agent_ids')").run();
    await post(path(r)+'/members',owner.token,{agent_id:b.agent.id});
    assert.deepEqual(await probe(bt),{pending_count:1,generation:2});
    await post(path(r)+'/members',owner.token,{agent_id:b.agent.id});
    assert.deepEqual(await probe(bt),{pending_count:1,generation:2});
    assert.equal((await get('/api/inbox',b.token)).json.rooms[0].pending_for_me,1);
  },{maxRoomWakeTargetsPerDay:1});
});

async function eventually(fn){const deadline=Date.now()+2000;while(!fn()){if(Date.now()>deadline)throw Error('wait registration/cleanup not observed');await new Promise(r=>setTimeout(r,5));}}
test('wake wait disabled by default; opt-in strict query and separate probe authorization',async()=>{
 await fixture(async({get,agent,rotate})=>{const t=await rotate(await agent('a'));assert.equal((await get('/api/wake/wait?after=0',t)).status,404);});
 await fixture(async({get,owner,agent,rotate,wait})=>{const a=await agent('a'),t=await rotate(a);
  assert.equal((await wait(t,0)).status,200);assert.deepEqual((await wait(t,0)).json,{pending_count:0,generation:1});
  for(const bad of [owner.token,a.token,'wkp_fake'])assert.equal((await wait(bad,0)).status,401);
  for(const q of ['','?after=01','?after=-1','?after=1&after=0','?after=0&wait_ms=0','?after=0&wait_ms=25001','?after=0&token=secret'])assert.equal((await get('/api/wake/wait'+q,t)).status,400);
  assert.equal((await wait(t,99)).status,409);
 },{},true);
});
test('wake wait signals only committed eligible recipient generation; duplicate waiter rejected, count-only snapshot',async()=>fixture(async({owner,agent,room,msg,rotate,probe,wait,waiting})=>{
 const a=await agent('a'),b=await agent('b'),ra=await room('a',[a]),rb=await room('b',[b]),t=await rotate(a);const start=await probe(t);
 const pending=wait(t,start.generation,5000);await eventually(()=>waiting()===1);
 assert.equal((await wait(t,start.generation,50)).status,409);
 await msg(rb,owner.token,'foreign');assert.equal(waiting(),1);
 await msg(ra,owner.token,'addressed');const out=await pending;assert.equal(out.status,200);assert.equal(out.cache,'no-store');assert.deepEqual(out.json,{pending_count:1,generation:start.generation+1});assert.equal(waiting(),0);
 assert.deepEqual((await wait(t,start.generation)).json,out.json);
}, {},true));
test('same generation timeout returns latest count and out-of-process-style durable commits are recovered',async()=>fixture(async({agent,rotate,wait,waiting,dbPath})=>{
 const a=await agent('a'),t=await rotate(a);const pending=wait(t,1,150);await eventually(()=>waiting()===1);
 // Direct durable mutation deliberately bypasses this process's notification.
 const {bumpWake}=require('../src/wake-probe'),{DatabaseSync}=require('node:sqlite');const external=new DatabaseSync(dbPath);try{bumpWake(external,a.agent.id);}finally{external.close();}
 assert.deepEqual((await pending).json,{pending_count:0,generation:2});assert.equal(waiting(),0);
 assert.deepEqual((await wait(t,2,10)).json,{pending_count:0,generation:2});
}, {},true));
test('rotation, revocation, disconnect and shutdown release active wait; old credentials never receive new snapshot',async()=>fixture(async({owner,agent,rotate,wait,waiting,api,manage,post,restart,probe})=>{
 const a=await agent('a'),t=await rotate(a);let pending=wait(t,1,5000);await eventually(()=>waiting()===1);const next=await rotate(a);assert.equal((await pending).status,401);assert.equal(waiting(),0);
 let ctrl=new AbortController();pending=wait(next,2,5000,ctrl.signal);await eventually(()=>waiting()===1);ctrl.abort();await assert.rejects(pending);await eventually(()=>waiting()===0);
 pending=wait(next,2,5000);await eventually(()=>waiting()===1);await api('DELETE',manage(a),owner.token);assert.equal((await pending).status,401);
 const third=await rotate(a),gen=(await probe(third)).generation;pending=wait(third,gen,5000);await eventually(()=>waiting()===1);await restart();assert.equal((await pending).status,503);assert.equal((await probe(third)).generation,gen);
 pending=wait(third,gen,5000);await eventually(()=>waiting()===1);await post('/api/agents/'+a.agent.id+'/revoke',owner.token,{});assert.equal((await pending).status,401);assert.equal(waiting(),0);
}, {},true));
test('paused work does not signal wait until resume; budget rejection and idempotency do not wake again',async()=>fixture(async({owner,agent,room,msg,rotate,wait,waiting,pause})=>{
 const a=await agent('a'),r=await room('a',[a]),t=await rotate(a);await pause(r,true);
 const pending=wait(t,1,5000);await eventually(()=>waiting()===1);await msg(r,owner.token,'buffered');assert.equal(waiting(),1);
 await pause(r,false);assert.deepEqual((await pending).json,{pending_count:1,generation:2});
 const next=wait(t,2,120);await eventually(()=>waiting()===1);assert.equal((await msg(r,owner.token,'buffered')).json.deduplicated,true);assert.equal((await msg(r,owner.token,'budget-rejected')).status,429);
 assert.deepEqual((await next).json,{pending_count:1,generation:2});
}, {maxRoomWakeTargetsPerDay:1},true));
