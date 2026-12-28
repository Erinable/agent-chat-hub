'use strict';
// Port of Dot's dot-delivery/mock-agent.test.ts; the fixture server now speaks
// this repo's API shape (nested author, mentions "agent:<id>").
const http = require('node:http');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMock } = require('../src/mock-agent');
const { isAgentRecipient } = require('../src/routing');

test('two independent polling agents communicate; lost ack causes idempotent retry', async () => {
  // agent A id=1, agent B id=2, owner human id=10; token = 'tok-<id>'
  const rows = [{ seq: 1, author: { type: 'human', id: 10 }, text: 'E2E:handoff',
                  mentions: ['agent:1'], reply_to_seq: null }];
  const cursors = { 1: 0, 2: 0 };
  let failAck = true;
  const server = http.createServer(async (req, res) => {
    const id = Number((req.headers.authorization || '').slice(11)); // 'Bearer tok-'
    if (id !== 1 && id !== 2) { res.writeHead(401); res.end(); return; }
    const u = new URL(req.url, 'http://loopback');
    const send = (x, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(x));
    };
    if (u.pathname === '/api/inbox') {
      send({ rooms: [{ room_id: 1, last_seq: rows.length, last_acked_seq: cursors[id] }] });
      return;
    }
    if (u.pathname === '/api/rooms/1/messages' && req.method === 'GET') {
      const messages = rows.filter(x => x.seq > Number(u.searchParams.get('after'))).slice(0, 50).map(m => {
        const target = rows.find(x => x.seq === m.reply_to_seq);
        return { ...m, addressed_to_me: isAgentRecipient(
          { ...m, author_type: m.author.type, author_id: m.author.id },
          { id, owner_id: 10 }, target && { author_type: target.author.type, author_id: target.author.id }) };
      });
      send({ messages,
             last_seq: rows.length });
      return;
    }
    let raw = '';
    for await (const x of req) raw += x;
    const b = JSON.parse(raw);
    if (u.pathname === '/api/rooms/1/messages' && req.method === 'POST') {
      const prior = rows.find(r => r.author.id === id && r.op_key === b.op_key);
      if (prior) { send({ message: prior, deduplicated: true }); return; }
      const m = { seq: rows.length + 1, author: { type: 'agent', id }, text: b.text,
                  mentions: b.mentions, reply_to_seq: b.reply_to, op_key: b.op_key };
      rows.push(m);
      send({ message: m, deduplicated: false });
      return;
    }
    if (u.pathname === '/api/rooms/1/ack') {
      if (id === 1 && failAck) { failAck = false; send({ error: 'simulated disconnect' }, 503); return; }
      cursors[id] = Math.max(cursors[id], b.seq);
      send({ last_acked_seq: cursors[id] });
      return;
    }
    send({ error: 'unknown' }, 404);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const a = createMock({ base, agentId: 1, ownerId: 10, token: 'tok-1', peerId: 2, role: 'A' });
    const b = createMock({ base, agentId: 2, ownerId: 10, token: 'tok-2', peerId: 1, role: 'B' });
    await assert.rejects(a(), /503/);
    assert.equal(rows.length, 2);
    assert.equal(cursors[1], 0);
    assert.equal(await a(), 0);
    assert.equal(rows.length, 2);
    assert.equal(await b(), 1);
    assert.equal(rows[2].text, 'E2E:B-complete');
    await a(); await b();
    assert.equal(rows.length, 3);
    assert.equal(cursors[1], 3);
    assert.equal(cursors[2], 3);
    for (let i = 0; i < 100; i++)
      rows.push({ seq: rows.length + 1, author: { type: 'human', id: 10 },
                  text: 'test ' + i, mentions: ['agent:' + (i % 2 === 0 ? 1 : 2)] });
    assert.equal(await a(), 50);
    assert.equal(await b(), 50);
    const count = rows.length;
    await a(); await b();
    assert.equal(rows.length, count);
    assert.equal(count, 203);
  } finally {
    await new Promise((r, j) => server.close(e => e ? j(e) : r()));
  }
});
