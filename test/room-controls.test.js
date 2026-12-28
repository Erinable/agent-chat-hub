'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createApp } = require('../src/server');
const { openDb } = require('../src/db');
const { fanout, deliverOne } = require('../src/worker');
const { createMock } = require('../src/mock-agent');

async function setup(f, dbPath = ':memory:') {
  const app=createApp({dbPath, workerIntervalMs:0});
  const base='http://127.0.0.1:'+await app.listen(0);
  async function api(method,path,token,body) {
    const r=await fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});
    return {status:r.status,json:await r.json()};
  }
  async function register(name) {
    const r=await api('POST','/api/auth/register',null,{email:name+'@x.test',name,password:'fixture1'});
    assert.equal(r.status,201);return r.json;
  }
  try {
    const owner=await register('owner'),other=await register('other');
    const a=(await api('POST','/api/agents',owner.token,{name:'A',webhook_url:'https://a.example'})).json;
    const b=(await api('POST','/api/agents',owner.token,{name:'B'})).json;
    const room=(await api('POST','/api/rooms',owner.token,{name:'controls'})).json.room;
    const prefix='/api/rooms/'+room.id;
    for(const a0 of [a,b]) assert.equal((await api('POST',prefix+'/members',owner.token,{agent_id:a0.agent.id})).status,201);
    assert.equal((await api('POST',prefix+'/members',owner.token,{user_id:other.user.id})).status,201);
    const msg=(token,key,mentions)=>api('POST',prefix+'/messages',token,{text:key,op_key:key,mentions});
    const ack=(token,seq)=>api('POST',prefix+'/ack',token,{seq});
    const pause=(token,paused)=>api('POST',prefix+'/pause',token,{paused});
    const inbox=async token=>(await api('GET','/api/inbox',token)).json.rooms[0];
    await f({app,base,api,owner,other,a,b,room,prefix,msg,ack,pause,inbox});
  }finally{await app.close();}
}

test('future ACK rejected atomically; valid ACK still separate from reads and monotonic',async()=>{
  await setup(async({owner,a,msg,ack,inbox})=>{
    assert.equal((await ack(a.token,1)).json.code,'ack_ahead');
    assert.equal((await ack(a.token,Number.MAX_SAFE_INTEGER+1)).status,400);
    assert.equal((await msg(owner.token,'one')).status,201);
    assert.equal((await ack(a.token,999999)).status,409);
    assert.equal((await inbox(a.token)).last_acked_seq,0);
    assert.equal((await inbox(a.token)).pending_for_me,1);
    const valid=await ack(a.token,1);
    assert.equal(valid.json.last_acked_seq,1);
    assert.equal(valid.json.last_read_seq,0);
    assert.equal((await ack(a.token,0)).json.last_acked_seq,1);
    assert.equal((await msg(owner.token,'two')).status,201);
    assert.equal((await inbox(a.token)).pending_for_me,1);
  });
});

test('owner-only pause buffers new human messages and blocks agent posts/wakes, then resumes',async()=>{
  await setup(async({app,base,api,owner,other,a,b,room,prefix,msg,pause,inbox})=>{
    const mock=createMock({base,agentId:b.agent.id,ownerId:owner.user.id,token:b.token});
    assert.equal((await msg(b.token,'before')).status,201);
    assert.equal((await msg(owner.token,'first')).status,201);
    assert.equal((await pause(a.token,true)).status,403);
    assert.equal((await pause(other.token,true)).status,403);
    assert.equal((await pause(owner.token,'true')).status,400);
    const paused=await pause(owner.token,true);
    assert.equal(paused.status,200);assert.equal(paused.json.paused,true);
    assert.equal((await pause(owner.token,true)).json.paused_at,paused.json.paused_at);
    const invalid=await msg(b.token,'blocked');
    assert.equal(invalid.status,409);assert.equal(invalid.json.code,'room_paused');
    assert.equal((await msg(b.token,'before')).json.deduplicated,true);
    assert.equal((await msg(owner.token,'second')).status,201);
    assert.equal((await inbox(b.token)).pending_for_me,0);
    assert.equal((await inbox(b.token)).paused_at,paused.json.paused_at);
    const visible=await api('GET',prefix+'/messages?after=0',b.token);
    assert.equal(visible.json.paused_at,paused.json.paused_at);
    assert.equal(visible.json.messages[1].addressed_to_me,true);
    // Frozen recipients remain historical; mock respects pause and does not ACK.
    assert.equal(await mock(),0);assert.equal((await inbox(b.token)).last_acked_seq,0);
    assert.equal(fanout(app.db),2);
    const delivered=[];
    const cfg={secretFor:()=>a.webhook_secret,deliver:async(_url,event)=>delivered.push(event.message_seq)};
    assert.equal(await deliverOne(app.db,cfg),false);
    assert.deepEqual(app.db.prepare('SELECT attempts FROM deliveries').all().map(x=>x.attempts),[0,0]);
    assert.equal((await pause(owner.token,false)).json.paused,false);
    assert.equal((await inbox(b.token)).pending_for_me,2);
    assert.equal(await mock(),2);
    while(await deliverOne(app.db,cfg)){}
    assert.deepEqual(delivered,[2,3]);
    assert.equal((await inbox(b.token)).pending_for_me,0);
    // Rejected post had no message or outbox reservation.
    assert.equal(app.db.prepare("SELECT count(*) n FROM messages WHERE op_key='blocked'").get().n,0);
    assert.equal((await msg(b.token,'blocked')).status,201);
  });
});

test('pause after claim but before send releases lease without using an attempt',async()=>{
  await setup(async({app,owner,a,msg,pause})=>{
    await msg(owner.token,'first',['agent:'+a.agent.id]);fanout(app.db);
    let calls=0;
    const cfg={secretFor:async()=>{await pause(owner.token,true);return a.webhook_secret;},
      deliver:async()=>{calls++;}};
    assert.equal(await deliverOne(app.db,cfg),true);
    assert.equal(calls,0);
    const d=app.db.prepare('SELECT attempts,claim_token,lease_until,status FROM deliveries').get();
    assert.equal(d.attempts,0);assert.equal(d.claim_token,null);assert.equal(d.lease_until,null);assert.equal(d.status,'pending');
    await pause(owner.token,false);
    assert.equal(await deliverOne(app.db,{...cfg,secretFor:()=>a.webhook_secret}),true);
    assert.equal(calls,1);
  });
});

test('restart preserves pause, frozen routing and daily reservation; legacy future ACK repaired once',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-chat-controls-')), file=join(dir,'state.db');
  try{
    let ids, ownerToken, agentToken, bToken;
    await setup(async({app,owner,a,b,room,pause,msg})=>{
      // Owner broadcast (no mentions): frozen targets are A and B.
      assert.equal((await msg(owner.token,'seed')).status,201);
      ids={room:room.id,agent:a.agent.id};
      ownerToken=owner.token;agentToken=a.token;bToken=b.token;
      await pause(owner.token,true);
    },file);
    const reopened=createApp({dbPath:file,workerIntervalMs:0,budget:{maxRoomWakeTargetsPerDay:2}});
    try {
      const base='http://127.0.0.1:'+await reopened.listen(0);
      const api=async(method,path,token,body)=>{
        const r=await fetch(base+path,{method,headers:{'content-type':'application/json',authorization:'Bearer '+token},...(body?{body:JSON.stringify(body)}:{})});
        return {status:r.status,json:await r.json()};
      };
      const prefix='/api/rooms/'+ids.room;
      assert.ok((await api('GET','/api/inbox',agentToken)).json.rooms[0].paused_at);
      assert.equal((await api('POST',prefix+'/pause',ownerToken,{paused:false})).status,200);
      assert.equal((await api('GET','/api/inbox',agentToken)).json.rooms[0].pending_for_me,1);
      assert.equal((await api('GET','/api/inbox',bToken)).json.rooms[0].pending_for_me,1);
      assert.equal((await api('GET',prefix+'/messages?after=0',agentToken)).json.messages[0].addressed_to_me,true);
      assert.equal((await api('GET',prefix+'/messages?after=0',bToken)).json.messages[0].addressed_to_me,true);
      const c=(await api('POST','/api/agents',ownerToken,{name:'C'})).json;
      assert.equal((await api('POST',prefix+'/members',ownerToken,{agent_id:c.agent.id})).status,201);
      // Late joiner C sees history but the frozen broadcast never targets it.
      assert.equal((await api('GET',prefix+'/messages?after=0',c.token)).json.messages[0].addressed_to_me,false);
      assert.equal((await api('GET','/api/inbox',c.token)).json.rooms[0].pending_for_me,0);
      const denied=await api('POST',prefix+'/messages',ownerToken,{text:'another',op_key:'another',mentions:['agent:'+c.agent.id]});
      assert.equal(denied.status,429);assert.equal(denied.json.code,'room_wake_budget');
      await api('POST',prefix+'/pause',ownerToken,{paused:true});
    } finally{await reopened.close();}
    let db=openDb(file);
    assert.ok(db.prepare('SELECT paused_at FROM rooms WHERE id=?').get(ids.room).paused_at);
    assert.equal(db.prepare("SELECT json_array_length(payload,'$.target_agent_ids') n FROM outbox").get().n,2);
    // Emulate pre-pause schema & invalid future ACK; migration should replay.
    db.prepare('UPDATE read_cursors SET last_acked_seq=99999 WHERE room_id=? AND member_type=? AND member_id=?').run(ids.room,'agent',ids.agent);
    db.exec('ALTER TABLE rooms DROP COLUMN paused_at');db.close();
    db=openDb(file);
    assert.equal(db.prepare('SELECT paused_at FROM rooms WHERE id=?').get(ids.room).paused_at,null);
    assert.equal(db.prepare("SELECT last_acked_seq FROM read_cursors WHERE member_type='agent' AND member_id=?").get(ids.agent).last_acked_seq,0);
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n,1);
    db.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('unpaused UI label claims dispatch allowed, not worker health',()=>{
  const html=readFileSync(join(__dirname,'..','public','index.html'),'utf8');
  assert.ok(html.includes('未暂停/允许派发'));
  assert.ok(!html.includes('Agent 正常运行'));
});
