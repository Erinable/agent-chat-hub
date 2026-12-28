'use strict';
// End-to-end handoff against the REAL main server (ephemeral port + temp DB):
// owner posts "E2E:handoff" mentioning only A -> A replies "E2E:from-A"
// mentioning B -> B replies "E2E:B-complete". Extra ticks must not duplicate.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/server');
const { createMock } = require('../src/mock-agent');

test('e2e: @A -> A replies @B -> B completes, against main server', async () => {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-e2e-')), 'e2e.db');
  const app = createApp({ dbPath, workerIntervalMs: 0 });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  const api = async (method, p, { token, body } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json',
                 ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  try {
    const owner = (await api('POST', '/api/auth/register',
      { body: { email: 'owner@x.test', name: 'Owner', password: 'secret1' } })).json;
    const mk = async (name) =>
      (await api('POST', '/api/agents', { token: owner.token, body: { name } })).json;
    const A = await mk('MockA'), B = await mk('MockB');
    const room = (await api('POST', '/api/rooms',
      { token: owner.token, body: { name: 'e2e' } })).json.room;
    for (const a of [A, B])
      await api('POST', `/api/rooms/${room.id}/members`,
        { token: owner.token, body: { agent_id: a.agent.id } });

    const tickA = createMock({ base, agentId: A.agent.id, ownerId: owner.user.id,
                               token: A.token, peerId: B.agent.id, role: 'A' });
    const tickB = createMock({ base, agentId: B.agent.id, ownerId: owner.user.id,
                               token: B.token, peerId: A.agent.id, role: 'B' });

    const post = await api('POST', `/api/rooms/${room.id}/messages`, {
      token: owner.token,
      body: { text: 'E2E:handoff', mentions: [`agent:${A.agent.id}`], op_key: 'e2e-1' },
    });
    assert.equal(post.status, 201);
    assert.deepEqual(post.json.message.mentions, [`agent:${A.agent.id}`]);

    assert.equal(await tickB(), 0); // B not mentioned yet: stays silent
    assert.equal(await tickA(), 1); // A hands off to B
    assert.equal(await tickB(), 1); // B completes
    assert.equal(await tickA(), 0); // no ping-pong / duplicates
    assert.equal(await tickB(), 0);

    const msgs = (await api('GET', `/api/rooms/${room.id}/messages?after=0&limit=50`,
      { token: owner.token })).json.messages;
    assert.deepEqual(msgs.map(m => [m.seq, m.author.type, m.author.id, m.text, m.reply_to_seq]), [
      [1, 'human', owner.user.id, 'E2E:handoff', null],
      [2, 'agent', A.agent.id, 'E2E:from-A', 1],
      [3, 'agent', B.agent.id, 'E2E:B-complete', 2],
    ]);
    assert.deepEqual(msgs[1].mentions, [`agent:${B.agent.id}`]);

    for (const a of [A, B]) {
      const inbox = (await api('GET', '/api/inbox', { token: a.token })).json;
      assert.equal(inbox.rooms[0].last_acked_seq, 3);
    }
    // poll-only agents: worker fanout consumes outbox, creates no deliveries
    await app.runWorkerOnce();
    assert.equal(app.db.prepare('SELECT COUNT(*) AS c FROM deliveries').get().c, 0);
    assert.equal(app.db.prepare(
      'SELECT COUNT(*) AS c FROM outbox WHERE processed_at IS NULL').get().c, 0);
  } finally {
    await app.close();
  }
});
