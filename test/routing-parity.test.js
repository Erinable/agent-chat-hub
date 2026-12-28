'use strict';
// Exercise one real HTTP server, two real polling clients and two local
// webhook receivers. Both transports must get the same recipient policy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/server');
const { createMock } = require('../src/mock-agent');

test('routing parity: explicit mention > reply target > owner broadcast', async () => {
  const prior = process.env.ALLOW_PRIVATE_WEBHOOKS;
  process.env.ALLOW_PRIVATE_WEBHOOKS = '1'; // isolated loopback fixtures only
  const events = [];
  const receiver = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    events.push({ agent: req.url.slice(1), ...JSON.parse(raw) });
    res.writeHead(200).end('ok');
  });
  await new Promise(r => receiver.listen(0, '127.0.0.1', r));
  const callback = 'http://127.0.0.1:' + receiver.address().port;
  const app = createApp({ dbPath: ':memory:', workerIntervalMs: 0 });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  const api = async (method, path, token, body) => {
    const r = await fetch(base + path, { method, headers: {
      'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await r.json();
    assert.ok(r.ok, method + ' ' + path + ' HTTP ' + r.status);
    return json;
  };
  try {
    const owner = await api('POST', '/api/auth/register', null,
      { email: 'routing@x.test', name: 'Owner', password: 'fixture1' });
    const A = await api('POST', '/api/agents', owner.token, { name: 'A', webhook_url: callback + '/A' });
    const B = await api('POST', '/api/agents', owner.token, { name: 'B', webhook_url: callback + '/B' });
    const room = (await api('POST', '/api/rooms', owner.token, { name: 'routing' })).room;
    const prefix = '/api/rooms/' + room.id;
    for (const a of [A, B]) await api('POST', prefix + '/members', owner.token, { agent_id: a.agent.id });
    const ticks = [A,B].map(a => createMock({ base, agentId: a.agent.id, ownerId: owner.user.id, token: a.token }));
    const seed = (await api('POST', prefix + '/messages', B.token,
      { text: 'B seed', op_key: 'seed-B' })).message;
    for (const tick of ticks) assert.equal(await tick(), 0);
    await app.runWorkerOnce();
    assert.deepEqual(events, []);
    const cases = [
      { body: { text: 'reply only', reply_to: seed.seq }, expect: ['B'] },
      { body: { text: 'plain broadcast' }, expect: ['A','B'] },
      { body: { text: 'explicit A', mentions: ['agent:' + A.agent.id] }, expect: ['A'] },
      { body: { text: 'mixed @A and reply B', mentions: ['agent:' + A.agent.id], reply_to: seed.seq }, expect: ['A'] },
      { body: { text: 'human only', mentions: ['human:' + owner.user.id] }, expect: [] },
      { body: { text: 'explicit both', mentions: ['agent:' + A.agent.id,'agent:' + B.agent.id] }, expect: ['A','B'] },
    ];
    for (const [i, c] of cases.entries()) {
      const m = (await api('POST', prefix + '/messages', owner.token,
        { ...c.body, op_key: 'route-' + i })).message;
      for (const [j, a] of [A,B].entries()) {
        const wanted = c.expect.includes(j===0?'A':'B');
        const inbox = (await api('GET','/api/inbox',a.token)).rooms[0];
        assert.equal(inbox.pending_for_me, Number(wanted), c.body.text + ' pending');
        const read = await api('GET', prefix + '/messages?after=' + (m.seq-1), a.token);
        assert.equal(read.messages[0].addressed_to_me, wanted, c.body.text + ' read');
        // Marking read is not acknowledging action: pending survives re-read.
        const afterRead = (await api('GET','/api/inbox',a.token)).rooms[0];
        assert.equal(afterRead.pending_for_me, Number(wanted), c.body.text + ' pending after read');
      }
      await app.runWorkerOnce();
      const webhook = events.filter(e => e.message_seq === m.seq).map(e => e.agent).sort();
      const polling = [];
      for (const [j,tick] of ticks.entries()) if (await tick()) polling.push(j===0?'A':'B');
      assert.deepEqual(webhook, c.expect, c.body.text + ' webhook');
      assert.deepEqual(polling, c.expect, c.body.text + ' polling');
      for (const tick of ticks) assert.equal(await tick(), 0, 'no duplicate or ping-pong');
    }
  } finally {
    await app.close();
    await new Promise(r => receiver.close(r));
    if (prior === undefined) delete process.env.ALLOW_PRIVATE_WEBHOOKS;
    else process.env.ALLOW_PRIVATE_WEBHOOKS = prior;
  }
});
