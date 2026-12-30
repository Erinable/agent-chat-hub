'use strict';
// Test-only driver for browser-handoff-smoke.py. Real Hub + existing poll
// mocks, no provider, credentials beyond disposable fixtures or public bind.
const assert = require('node:assert/strict');
const { createInterface } = require('node:readline');
const { createApp } = require('../../src/server');
const { createMock } = require('../../src/mock-agent');

const dbPath = process.argv[2];
assert.ok(dbPath);
const app = createApp({ dbPath, workerIntervalMs: 0 });
const emit = value => console.log(JSON.stringify(value));
const at = () => Date.now();

(async () => {
  const origin = 'http://127.0.0.1:' + await app.listen(0);
  assert.equal(app.server.address().address, '127.0.0.1');
  async function api(path, token, body, status = body === undefined ? 200 : 201) {
    const r = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(r.status, status, path);
    return r.json();
  }
  const owner = await api('/api/auth/register', null, { email: 'visible@example.test', name: 'Fixture owner', password: 'synthetic-fixture-only' });
  const roles = ['A', 'B', 'C'];
  const agents = {};
  for (const role of roles) agents[role] = await api('/api/agents', owner.token, { name: 'Mock' + role });
  const { room } = await api('/api/rooms', owner.token, { name: 'Visible handoff' });
  const prefix = '/api/rooms/' + room.id;
  for (const role of roles) await api(prefix + '/members', owner.token, { agent_id: agents[role].agent.id });
  const roleOf = id => roles.find(role => agents[role].agent.id === id);
  const events = [];
  const mocks = {};
  for (const role of roles) {
    // Instrument the existing mock's actual HTTP boundary, not a parallel
    // implementation. "handler_read_ms" is observation of its addressed
    // input returned by json(), not model start or provider latency.
    const fetcher = async (url, options) => {
      const p = new URL(url);
      const reply = p.pathname === prefix + '/messages' && options.method === 'POST';
      const input = reply ? JSON.parse(options.body).reply_to : null;
      const submitted = reply ? at() : null;
      const r = await fetch(url, options);
      const json = r.json.bind(r);
      return { ok: r.ok, status: r.status, json: async () => {
        const value = await json();
        if (options.method === 'GET' && p.pathname === prefix + '/messages') {
          for (const m of value.messages || []) {
            if (m.addressed_to_me) events.push({ role, kind: 'handler_read', input_seq: m.seq, at_ms: at() });
          }
        }
        if (reply) events.push({ role, kind: 'reply', input_seq: input, reply_seq: value.message.seq,
          submitted_ms: submitted, commit_observed_ms: at(), created_at: value.message.created_at,
          deduplicated: Boolean(value.deduplicated) });
        return value;
      } };
    };
    mocks[role] = createMock({
      base: origin, token: agents[role].token, ownerId: owner.user.id,
      agentId: agents[role].agent.id, role,
      peerId: role === 'A' ? agents.B.agent.id : role === 'B' ? agents.A.agent.id : undefined,
    }, fetcher);
  }
  function targets(seq) {
    const row = app.db.prepare('SELECT payload,created_at FROM outbox WHERE room_id=? AND message_seq=?').get(room.id, seq);
    assert.ok(row, 'accepted message has durable outbox row');
    return { roles: JSON.parse(row.payload).target_agent_ids.map(roleOf).sort(), created_at: row.created_at };
  }
  async function pending(expected) {
    for (const role of roles) {
      const row = (await api('/api/inbox', agents[role].token)).rooms[0];
      assert.equal(row.pending_for_me, expected.includes(role) ? 1 : 0, 'pending for ' + role);
    }
  }
  async function drain() {
    for (const role of roles) assert.equal(await mocks[role](), 0, 'extra tick of ' + role);
  }
  async function snapshot() {
    const msgs = (await api(prefix + '/messages?after=0&limit=100', owner.token)).messages;
    const result = msgs.map(m => ({ seq: m.seq, author: m.author.type === 'human' ? 'owner' : roleOf(m.author.id),
      text: m.text, reply_to: m.reply_to_seq, targets: targets(m.seq).roles }));
    for (const role of roles) {
      const row = (await api('/api/inbox', agents[role].token)).rooms[0];
      assert.equal(row.last_acked_seq, msgs.length, 'ack ' + role);
      assert.equal(row.pending_for_me, 0, 'pending ' + role);
    }
    return result;
  }
  async function post(token, body) {
    const submitted_ms = at();
    const r = await api(prefix + '/messages', token, body);
    const accepted_ms = at();
    return { seq: r.message.seq, submitted_ms, accepted_ms, outbox: targets(r.message.seq) };
  }
  function counts(start) {
    const trace = events.slice(start);
    return Object.fromEntries(roles.map(role => [role, {
      addressed_reads: trace.filter(e => e.role === role && e.kind === 'handler_read').length,
      reply_submits: trace.filter(e => e.role === role && e.kind === 'reply').length,
      new_replies: trace.filter(e => e.role === role && e.kind === 'reply' && !e.deduplicated).length,
    }]));
  }
  const one = { addressed_reads: 1, reply_submits: 1, new_replies: 1 };
  const zero = { addressed_reads: 0, reply_submits: 0, new_replies: 0 };

  emit({ ready: true, origin, room_id: room.id });
  let phase = 0;
  const commands = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of commands) {
      const command = JSON.parse(line);
      const start = events.length;
      if (command === 'directed' && phase === 0) {
        const input = await post(owner.token, { text: 'E2E:handoff', mentions: ['agent:' + agents.A.agent.id], op_key: 'visible-1' });
        assert.deepEqual(input.outbox.roles, ['A']);
        await pending(['A']);
        assert.equal(await mocks.B(), 0);
        assert.equal(await mocks.C(), 0);
        assert.equal(await mocks.A(), 1);
        assert.deepEqual(targets(2).roles, ['B']);
        await pending(['B']);
        assert.equal(await mocks.C(), 0);
        assert.equal(await mocks.B(), 1);
        // B's linked response targets A by reply-to, but A's mock has
        // no rule to reply again: it reads and ACKs without a cascade.
        assert.deepEqual(targets(3).roles, ['A']);
        await pending(['A']);
        await drain();
        const messages = await snapshot();
        assert.deepEqual(messages.map(m => [m.seq, m.author, m.text, m.reply_to, m.targets]), [
          [1, 'owner', 'E2E:handoff', null, ['A']],
          [2, 'A', 'E2E:from-A', 1, ['B']],
          [3, 'B', 'E2E:B-complete', 2, ['A']],
        ]);
        assert.deepEqual(counts(start), { A: {...one, addressed_reads: 2}, B: one, C: zero });
        emit({ case: command, input, counts: counts(start), trace: events.slice(start), messages, ack: 3 });
      } else if (command === 'broadcast' && phase === 1) {
        const input = await post(owner.token, { text: 'Fixture broadcast', op_key: 'visible-2' });
        assert.deepEqual(input.outbox.roles, roles);
        await pending(roles);
        for (const role of roles) assert.equal(await mocks[role](), 1);
        await drain();
        const messages = await snapshot();
        assert.deepEqual(messages.slice(3).map(m => [m.seq, m.author, m.reply_to, m.targets]),
          [[4, 'owner', null, roles], [5, 'A', 4, []], [6, 'B', 4, []], [7, 'C', 4, []]]);
        assert.deepEqual(counts(start), { A: one, B: one, C: one });
        emit({ case: command, input, counts: counts(start), messages: messages.slice(3), ack: 7 });
      } else if (command === 'chatter' && phase === 2) {
        const input = await post(agents.A.token, { text: 'Fixture agent chatter (no target)', op_key: 'visible-3' });
        assert.deepEqual(input.outbox.roles, []);
        await pending([]);
        await drain();
        const messages = await snapshot();
        assert.equal(messages.length, 8);
        assert.deepEqual(counts(start), { A: zero, B: zero, C: zero });
        assert.deepEqual(messages.at(-1), { seq: 8, author: 'A', text: 'Fixture agent chatter (no target)', reply_to: null, targets: [] });
        await app.runWorkerOnce();
        assert.equal(app.db.prepare('SELECT COUNT(*) c FROM deliveries').get().c, 0);
        assert.equal(app.db.prepare('SELECT COUNT(*) c FROM outbox WHERE processed_at IS NULL').get().c, 0);
        emit({ case: command, input, counts: counts(start), messages: messages.slice(7), ack: 8 });
      } else if (command === 'stop' && phase === 3) {
        emit({ done: true });
        break;
      } else throw Error('unexpected fixture command');
      phase++;
    }
  } finally {
    commands.close();
    process.stdin.pause();
    await app.close();
  }
})().catch(error => { console.error(error.message); process.exit(1); });
