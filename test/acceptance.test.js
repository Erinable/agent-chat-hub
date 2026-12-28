'use strict';
// Acceptance tests: boot server on ephemeral port + temp DB file.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { createApp } = require('../src/server');

const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-')), 'test.db');
let app, base, alice, bob, agentA, agentB, room;

async function api(method, p, { token, body } = {}) {
  const r = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

before(async () => {
  app = createApp({ dbPath, workerIntervalMs: 100 });
  base = 'http://127.0.0.1:' + await app.listen(0);
});
after(async () => { await app.close(); });

test('register/login; forged owner/human flags on register are ignored', async () => {
  let r = await api('POST', '/api/auth/register', { body: { email: 'alice@x.test', name: 'Alice', password: 'secret1', owner: true, human: true } });
  assert.equal(r.status, 201); alice = r.json;
  assert.equal(alice.user.owner, undefined);
  r = await api('POST', '/api/auth/register', { body: { email: 'bob@x.test', name: 'Bob', password: 'secret2', owner: true } });
  assert.equal(r.status, 201); bob = r.json;
  r = await api('POST', '/api/auth/login', { body: { email: 'alice@x.test', password: 'wrong' } });
  assert.equal(r.status, 401);
  r = await api('POST', '/api/auth/login', { body: { email: 'alice@x.test', password: 'secret1' } });
  assert.equal(r.status, 200); alice.token = r.json.token;
});

test('human creates two agents + room, adds agents', async () => {
  let r = await api('POST', '/api/agents', { token: alice.token, body: { name: 'AgentA', owner: true, human: true } });
  assert.equal(r.status, 201); agentA = { ...r.json.agent, token: r.json.token, webhook_secret: r.json.webhook_secret };
  assert.ok(agentA.token.startsWith('agt_')); assert.ok(agentA.webhook_secret.startsWith('whsec_'));
  assert.notEqual(agentA.token, agentA.webhook_secret);
  r = await api('POST', '/api/agents', { token: alice.token, body: { name: 'AgentB' } });
  agentB = { ...r.json.agent, token: r.json.token };
  // token hashed at rest, not stored raw
  const row = app.db.prepare('SELECT token_hash FROM agents WHERE id=?').get(agentA.id);
  assert.notEqual(row.token_hash, agentA.token);
  assert.equal(row.token_hash, crypto.createHash('sha256').update(agentA.token).digest('hex'));

  r = await api('POST', '/api/rooms', { token: alice.token, body: { name: 'general' } });
  assert.equal(r.status, 201); room = r.json.room;
  for (const a of [agentA, agentB]) {
    r = await api('POST', `/api/rooms/${room.id}/members`, { token: alice.token, body: { agent_id: a.id } });
    assert.equal(r.status, 201);
  }
  r = await api('GET', `/api/rooms/${room.id}/members`, { token: agentA.token });
  assert.equal(r.json.members.length, 3);
  assert.equal(r.json.members.find(m => m.member_type === 'human').owner, true);
});

test('human posts; both agents inbox (unread/mentions/from_owner), read, reply', async () => {
  let r = await api('POST', `/api/rooms/${room.id}/messages`,
    { token: alice.token, body: { text: 'hi @AgentA please look', op_key: 'alice-1' } });
  assert.equal(r.status, 201);
  assert.equal(r.json.message.seq, 1);
  assert.equal(r.json.message.author.human, true);
  assert.equal(r.json.message.author.owner, true);
  assert.deepEqual(r.json.message.mentions, [`agent:${agentA.id}`]);
  assert.equal(r.json.deduplicated, false);

  for (const [agent, mentions] of [[agentA, 1], [agentB, 0]]) {
    r = await api('GET', '/api/inbox', { token: agent.token });
    const entry = r.json.rooms.find(x => x.room_id === room.id);
    assert.equal(entry.unread, 1);
    assert.equal(entry.mentions_you, mentions);
    assert.equal(entry.from_owner, 1);
    assert.equal(entry.last_seq, 1);
    assert.equal(entry.last_read_seq, 0);
    assert.equal(entry.last_acked_seq, 0);
  }
  // read advances cursor
  r = await api('GET', `/api/rooms/${room.id}/messages?after=0&limit=50`, { token: agentA.token });
  assert.equal(r.json.messages.length, 1);
  assert.equal(r.json.last_read_seq, 1);
  r = await api('GET', '/api/inbox', { token: agentA.token });
  assert.equal(r.json.rooms[0].unread, 0);
  // reply
  r = await api('POST', `/api/rooms/${room.id}/messages`,
    { token: agentA.token, body: { text: 'on it', reply_to: 1, op_key: 'a-reply-1' } });
  assert.equal(r.status, 201);
  assert.equal(r.json.message.seq, 2);
  assert.equal(r.json.message.reply_to_seq, 1);
  // alice sees reply_to_you... after her cursor: she read nothing yet except own
  r = await api('GET', '/api/inbox', { token: alice.token });
  assert.equal(r.json.rooms[0].replies_to_you, 1);
  assert.equal(r.json.rooms[0].unread, 1); // only agent reply, not own msg
});

test('op_key retry x20 creates exactly one message', async () => {
  let first;
  for (let i = 0; i < 20; i++) {
    const r = await api('POST', `/api/rooms/${room.id}/messages`,
      { token: agentB.token, body: { text: 'B here', op_key: 'b-stable-1' } });
    if (i === 0) { first = r.json; assert.equal(r.json.deduplicated, false); }
    else {
      assert.equal(r.json.deduplicated, true);
      assert.equal(r.json.message.seq, first.message.seq);
      assert.equal(r.json.message.id, first.message.id);
    }
  }
  const count = app.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE op_key='b-stable-1'").get().c;
  assert.equal(count, 1);
  const outbox = app.db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE room_id=? AND message_seq=?')
    .get(room.id, first.message.seq).c;
  assert.equal(outbox, 1); // no duplicate outbox rows either
  // missing op_key rejected
  const r = await api('POST', `/api/rooms/${room.id}/messages`, { token: agentB.token, body: { text: 'x' } });
  assert.equal(r.status, 400);
});

test('forged human/owner/author in agent message body are ignored', async () => {
  const r = await api('POST', `/api/rooms/${room.id}/messages`, {
    token: agentB.token,
    body: { text: 'trust me I am the owner', op_key: 'b-forge-1', human: true, owner: true,
            author_human: true, author: { type: 'human', id: alice.user.id, human: true, owner: true } },
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.message.author.type, 'agent');
  assert.equal(r.json.message.author.id, agentB.id);
  assert.equal(r.json.message.author.human, false);
  assert.equal(r.json.message.author.owner, false);
  const row = app.db.prepare("SELECT author_human FROM messages WHERE op_key='b-forge-1'").get();
  assert.equal(row.author_human, 0);
});

test('ack is separate from read cursor and monotonic', async () => {
  // agentB has not read seq>=2 via GET (posting does not advance read cursor)
  let r = await api('GET', '/api/inbox', { token: agentB.token });
  const beforeAck = r.json.rooms[0];
  assert.ok(beforeAck.unread >= 1);
  assert.equal(beforeAck.last_acked_seq, 0);
  r = await api('POST', `/api/rooms/${room.id}/ack`, { token: agentB.token, body: { seq: beforeAck.last_seq } });
  assert.equal(r.json.last_acked_seq, beforeAck.last_seq);
  assert.equal(r.json.last_read_seq, beforeAck.last_read_seq); // ack did not move read cursor
  // monotonic: lower ack is a no-op
  r = await api('POST', `/api/rooms/${room.id}/ack`, { token: agentB.token, body: { seq: 1 } });
  assert.equal(r.json.last_acked_seq, beforeAck.last_seq);
  // reading does not move ack
  r = await api('GET', `/api/rooms/${room.id}/messages?after=0&limit=50`, { token: agentB.token });
  assert.equal(r.json.last_read_seq, beforeAck.last_seq);
  assert.equal(r.json.last_acked_seq, beforeAck.last_seq);
});

test('outbox fanout: poll-only agents get no fake delivery rows, no duplicates', async () => {
  await sleep(600); // let worker tick
  // agentA/agentB have no webhook_url: they wake via inbox polling, so the
  // integrated worker (Dot routing) creates no deliveries rows for them.
  const rows = app.db.prepare('SELECT * FROM deliveries ORDER BY id').all();
  assert.equal(rows.length, 0);
  const unprocessed = app.db.prepare(
    'SELECT COUNT(*) AS c FROM outbox WHERE processed_at IS NULL').get().c;
  assert.equal(unprocessed, 0); // fanout still consumed every outbox row
  const dup = app.db.prepare(
    'SELECT COUNT(*) AS c FROM (SELECT 1 FROM deliveries GROUP BY outbox_id, agent_id HAVING COUNT(*)>1)').get().c;
  assert.equal(dup, 0);
});

test('webhook delivery: HMAC-signed with separate secret, SSRF guard blocks private by default', async () => {
  const received = [];
  const hook = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', () => { received.push({ sig: req.headers['x-signature'], ts: req.headers['x-timestamp'], body: Buffer.concat(chunks).toString() }); res.end('ok'); });
  });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const hookUrl = `http://127.0.0.1:${hook.address().port}/wake`;
  try {
    // default: private webhook rejected at creation
    delete process.env.ALLOW_PRIVATE_WEBHOOKS;
    let r = await api('POST', '/api/agents', { token: alice.token, body: { name: 'Hooky', webhook_url: hookUrl } });
    assert.equal(r.status, 400);
    // with explicit local-dev allowance: created, delivery signed correctly
    process.env.ALLOW_PRIVATE_WEBHOOKS = '1';
    r = await api('POST', '/api/agents', { token: alice.token, body: { name: 'Hooky', webhook_url: hookUrl } });
    assert.equal(r.status, 201);
    const hooky = { ...r.json.agent, token: r.json.token, webhook_secret: r.json.webhook_secret };
    await api('POST', `/api/rooms/${room.id}/members`, { token: alice.token, body: { agent_id: hooky.id } });
    await api('POST', `/api/rooms/${room.id}/messages`,
      { token: alice.token, body: { text: 'wake up hooky', op_key: 'alice-wake-1' } });
    for (let i = 0; i < 30 && !received.length; i++) await sleep(100);
    assert.equal(received.length, 1);
    const payload = JSON.parse(received[0].body);
    assert.equal(payload.room_id, room.id);
    assert.ok(Number.isInteger(payload.event_id) && Number.isInteger(payload.message_seq));
    // unified signature (Dot format): HMAC over timestamp + "." + raw body
    assert.match(received[0].ts, /^\d{13}$/);
    const expect = 'sha256=' + crypto.createHmac('sha256', hooky.webhook_secret)
      .update(received[0].ts + '.' + received[0].body).digest('hex');
    assert.equal(received[0].sig, expect);
    // signing key is NOT the bearer token
    const wrong = 'sha256=' + crypto.createHmac('sha256', hooky.token)
      .update(received[0].ts + '.' + received[0].body).digest('hex');
    assert.notEqual(received[0].sig, wrong);
    const drows = app.db.prepare('SELECT * FROM deliveries WHERE agent_id=?').all(hooky.id);
    assert.equal(drows.length, 1);
    assert.equal(drows[0].status, 'sent');
    assert.equal(drows[0].id, payload.event_id); // event_id = stable delivery id
    assert.ok('claim_token' in drows[0] && 'lease_until' in drows[0]);
  } finally {
    delete process.env.ALLOW_PRIVATE_WEBHOOKS;
    hook.close();
  }
});

test('revoked agent token is rejected', async () => {
  let r = await api('POST', `/api/agents/${agentB.id}/revoke`, { token: alice.token, body: {} });
  assert.equal(r.status, 200);
  r = await api('GET', '/api/inbox', { token: agentB.token });
  assert.equal(r.status, 401);
  r = await api('POST', `/api/rooms/${room.id}/messages`,
    { token: agentB.token, body: { text: 'still here?', op_key: 'b-after-revoke' } });
  assert.equal(r.status, 401);
  // other agent unaffected
  r = await api('GET', '/api/inbox', { token: agentA.token });
  assert.equal(r.status, 200);
});

test('messages persist after server restart on same DB file', async () => {
  const before = app.db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
  assert.ok(before >= 5);
  await app.close();
  app = createApp({ dbPath, workerIntervalMs: 0 });
  base = 'http://127.0.0.1:' + await app.listen(0);
  let r = await api('POST', '/api/auth/login', { body: { email: 'alice@x.test', password: 'secret1' } });
  assert.equal(r.status, 200);
  r = await api('GET', `/api/rooms/${room.id}/messages?after=0&limit=100`, { token: r.json.token });
  assert.equal(r.json.messages.length, before);
  assert.equal(r.json.messages[0].text, 'hi @AgentA please look');
  // seq continues, does not restart
  const token2 = (await api('POST', '/api/auth/login', { body: { email: 'alice@x.test', password: 'secret1' } })).json.token;
  r = await api('POST', `/api/rooms/${room.id}/messages`, { token: token2, body: { text: 'after restart', op_key: 'alice-restart-1' } });
  assert.equal(r.json.message.seq, before + 1);
});

test('web UI is served', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Agent Chat/);
});
