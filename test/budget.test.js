'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const { resolveBudget, checkBudget } = require('../src/budget');
const { fanout } = require('../src/worker');

async function withApp(budget, f) {
  const app = createApp({ dbPath: ':memory:', workerIntervalMs: 0, budget });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  async function api(method, path, token, body) {
    const r = await fetch(base + path, { method, headers: {
      'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status:r.status, json:await r.json() };
  }
  async function setup() {
    const owner = (await api('POST','/api/auth/register',null,{email:'budget@x.test',name:'Owner',password:'fixture1'})).json;
    async function agent(name, webhook_url) {
      const result = await api('POST','/api/agents',owner.token,{name,webhook_url});
      assert.equal(result.status,201);
      return result.json;
    }
    async function room(name, agents) {
      const r = (await api('POST','/api/rooms',owner.token,{name})).json.room;
      for (const a of agents) assert.equal((await api('POST','/api/rooms/'+r.id+'/members',owner.token,{agent_id:a.agent.id})).status,201);
      return r;
    }
    async function msg(r, token, opKey, mentions, reply_to) {
      return api('POST','/api/rooms/'+r.id+'/messages',token,{text:'fixture '+opKey,op_key:opKey,mentions,reply_to});
    }
    return { owner,agent,room,msg };
  }
  try { await f({ app,api,...await setup() }); } finally { await app.close(); }
}

test('turn budget blocks ping-pong even without reply_to; retry free; human resets',async()=>{
  await withApp({maxConsecutiveAgentMessages:3,maxAgentMessagesPerMinute:100,maxRoomAgentMessagesPerMinute:100},async({app,owner,agent,room,msg})=>{
    const a=await agent('A'),b=await agent('B'),r=await room('loop',[a,b]);
    const first=await msg(r,owner.token,'start');assert.equal(first.status,201);
    for (let i=0;i<3;i++) {
      const sender=i%2?a:b,other=i%2?b:a;
      assert.equal((await msg(r,sender.token,'turn-'+i,['agent:'+other.agent.id])).status,201);
    }
    const blocked=await msg(r,a.token,'turn-block',['agent:'+b.agent.id]);
    assert.equal(blocked.status,429);assert.equal(blocked.json.code,'agent_turn_limit');
    // Retries of a previously committed message return the original even when
    // the room is budget-blocked. They create no new message or reservation.
    const retry=await msg(r,b.token,'turn-0',['agent:'+a.agent.id]);
    assert.equal(retry.status,200);assert.equal(retry.json.deduplicated,true);
    assert.equal(app.db.prepare('SELECT count(*) n FROM outbox').get().n,4);
    assert.equal((await msg(r,owner.token,'reset')).status,201);
    assert.equal((await msg(r,a.token,'new-turn')).status,201);
    assert.equal(app.db.prepare('SELECT count(*) n FROM messages').get().n,6);
  });
});
test('per-agent rate limit is global across rooms and atomically admits at most N concurrent posts',async()=>{
  await withApp({maxConsecutiveAgentMessages:100,maxAgentMessagesPerMinute:3,maxRoomAgentMessagesPerMinute:100},async({app,owner,agent,room,msg})=>{
    const a=await agent('A'),r1=await room('one',[a]),r2=await room('two',[a]);
    const posts=await Promise.all(Array.from({length:12},(_,i)=>msg(i%2?r1:r2,a.token,'rate-'+i)));
    assert.equal(posts.filter(r=>r.status===201).length,3);
    assert.equal(posts.filter(r=>r.status===429&&r.json.code==='agent_rate_limit').length,9);
    assert.equal(app.db.prepare('SELECT count(*) n FROM outbox').get().n,3);
    // Backdate only our isolated fixture rows to exercise window expiry.
    app.db.prepare('UPDATE messages SET created_at=?').run(new Date(Date.now()-61000).toISOString());
    assert.equal((await msg(r1,a.token,'after-window')).status,201);
    // Cross-room reuse cannot disclose the prior room's message.
    const mismatch=await msg(r2,a.token,'after-window');
    assert.equal(mismatch.status,409);
    assert.equal(mismatch.json.message,undefined);
  });
});
test('room aggregate rate limit spans all agents; human post does not reset time window',async()=>{
 await withApp({maxConsecutiveAgentMessages:100,maxAgentMessagesPerMinute:100,maxRoomAgentMessagesPerMinute:2},async({owner,agent,room,msg})=>{
  const a=await agent('A'),b=await agent('B'),r=await room('both',[a,b]);
  assert.equal((await msg(r,a.token,'a')).status,201);
  assert.equal((await msg(r,b.token,'b')).status,201);
  assert.equal((await msg(r,owner.token,'human')).status,201);
  const result=await msg(r,b.token,'b2');
  assert.equal(result.status,429);assert.equal(result.json.code,'room_agent_rate_limit');
 });
});
test('wake reservation freezes recipients, counts poll+webhook, refuses over-budget atomically',async()=>{
 await withApp({maxRoomWakeTargetsPerDay:3},async({app,api,owner,agent,room,msg})=>{
  const a=await agent('A','https://a.example'),b=await agent('B'),r=await room('targets',[a,b]);
  const first=await msg(r,owner.token,'broadcast');assert.equal(first.status,201);
  // New agent cannot become an extra recipient of an already reserved message.
  const c=await agent('C','https://c.example');
  assert.equal((await api('POST','/api/rooms/'+r.id+'/members',owner.token,{agent_id:c.agent.id})).status,201);
  const visible=(await api('GET','/api/rooms/'+r.id+'/messages?after=0',c.token)).json;
  assert.equal(visible.messages[0].addressed_to_me,false);
  assert.equal((await api('GET','/api/inbox',c.token)).json.rooms[0].pending_for_me,0);
  assert.equal(fanout(app.db),1);
  assert.deepEqual(app.db.prepare('SELECT agent_id FROM deliveries').all().map(x=>x.agent_id),[a.agent.id]);
  assert.equal((await msg(r,owner.token,'exact',['agent:'+b.agent.id])).status,201);
  const over=await msg(r,owner.token,'exceed',['agent:'+c.agent.id]);
  assert.equal(over.status,429);assert.equal(over.json.code,'room_wake_budget');
  assert.equal(app.db.prepare('SELECT count(*) n FROM outbox').get().n,2);
  assert.equal((await msg(r,owner.token,'broadcast')).json.deduplicated,true);
  // Sending a non-agent-addressed message is allowed at cap.
  assert.equal((await msg(r,owner.token,'human-only',['human:'+owner.user.id])).status,201);
  const total=app.db.prepare("SELECT sum(json_array_length(payload,'$.target_agent_ids')) n FROM outbox").get().n;
  assert.equal(total,3);
  const tomorrow=Date.parse(new Date(Date.now()+86400e3).toISOString().slice(0,10)+'T00:00:00.000Z');
  assert.equal(checkBudget(app.db,r.id,{type:'human',id:owner.user.id},3,resolveBudget({maxRoomWakeTargetsPerDay:3}),tomorrow),null);
 });
});
test('invalid budget configuration fails fast',()=>{
 assert.throws(()=>resolveBudget({maxConsecutiveAgentMessages:0}),/invalid budget/);
 assert.throws(()=>resolveBudget({maxRoomWakeTargetsPerDay:NaN}),/invalid budget/);
});
