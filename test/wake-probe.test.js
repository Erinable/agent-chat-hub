'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createApp}=require('../src/server');

async function fixture(fn,budget={}) {
  const dir=mkdtempSync(join(tmpdir(),'wake-probe-')),dbPath=join(dir,'state.db');
  let app,base;
  async function restart(){if(app)await app.close();app=createApp({dbPath,workerIntervalMs:0,budget});base='http://127.0.0.1:'+await app.listen(0);}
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
    await fn({api,post,get,owner,other,agent,room,path,msg,ack,pause,manage,rotate,probe,restart,db:()=>app.db});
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
