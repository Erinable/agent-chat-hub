'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createApp } = require('../src/server');
const { openDb } = require('../src/db');
const { migrateWorker } = require('../src/worker');
const { parseWorkerConfig, resolveServerWorkerIntervalMs, createWorkerRunner } =
  require('../src/worker-process');

const WORKER_CLI = join(__dirname, '..', 'src', 'worker-process.js');

// Real API server (in-process worker OFF) on a temp DB file, one owner, one
// webhook agent in a room. Returns handles; caller closes app + cleans dir.
async function setup(t, webhookUrl = 'https://a.example/hook') {
  const dir = mkdtempSync(join(tmpdir(), 'agent-chat-worker-'));
  const dbPath = join(dir, 'state.db');
  const app = createApp({ dbPath, workerIntervalMs: 0 });
  const base = 'http://127.0.0.1:' + await app.listen(0);
  const api = async (method, path, token, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };
  const owner = (await api('POST', '/api/auth/register', null,
    { email: 'owner@x.test', name: 'owner', password: 'fixture1' })).json;
  const agent = (await api('POST', '/api/agents', owner.token,
    { name: 'A', webhook_url: webhookUrl })).json;
  assert.ok(agent.agent.id, 'agent created');
  const room = (await api('POST', '/api/rooms', owner.token, { name: 'ops' })).json.room;
  assert.equal((await api('POST', `/api/rooms/${room.id}/members`, owner.token,
    { agent_id: agent.agent.id })).status, 201);
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, dbPath, app, api, owner, agent, room };
}

test('worker CLI config: defaults, env, flags win, invalid rejected', () => {
  const dflt = parseWorkerConfig([], {});
  assert.equal(dflt.intervalMs, 500);
  assert.equal(dflt.maxAttempts, 6);
  assert.equal(dflt.leaseMs, 30000);
  assert.equal(dflt.batch, 100);
  assert.equal(dflt.once, false);
  assert.ok(dflt.dbPath.endsWith('data.db'));

  const env = { DB_PATH: '/tmp/x.db', WORKER_INTERVAL_MS: '250', WORKER_BATCH: '5',
                ALLOW_PRIVATE_WEBHOOKS: '1' };
  const fromEnv = parseWorkerConfig([], env);
  assert.equal(fromEnv.dbPath, '/tmp/x.db');
  assert.equal(fromEnv.intervalMs, 250);
  assert.equal(fromEnv.batch, 5);
  assert.equal(fromEnv.allowPrivateWebhooks, true);

  const flags = parseWorkerConfig(
    ['--db', '/tmp/y.db', '--interval-ms', '100', '--once', '--max-attempts', '3',
     '--lease-ms', '20000', '--batch', '7'], env);
  assert.deepEqual(
    [flags.dbPath, flags.intervalMs, flags.once, flags.maxAttempts, flags.leaseMs, flags.batch],
    ['/tmp/y.db', 100, true, 3, 20000, 7]);

  assert.throws(() => parseWorkerConfig(['--nope'], {}), /unknown argument/);
  assert.throws(() => parseWorkerConfig(['--db'], {}), /missing value/);
  assert.throws(() => parseWorkerConfig(['--interval-ms', '10'], {}), /invalid --interval-ms/);
  assert.throws(() => parseWorkerConfig(['--lease-ms', '1000'], {}), /invalid --lease-ms/);
  assert.throws(() => parseWorkerConfig(['--db', ':memory:'], {}), /real DB file/);
  assert.throws(() => parseWorkerConfig([], { WORKER_BATCH: '0' }), /invalid WORKER_BATCH/);
  assert.equal(parseWorkerConfig(['--help'], {}).help, true);
  // Flags win: only the winning value is validated, so an invalid env
  // value overridden by a flag must not reject the command.
  assert.equal(
    parseWorkerConfig(['--interval-ms', '100'], { WORKER_INTERVAL_MS: '40' }).intervalMs, 100);
  assert.equal(
    parseWorkerConfig(['--batch', '5'], { WORKER_BATCH: '0' }).batch, 5);
  assert.throws(() => parseWorkerConfig(['--interval-ms', '40'],
    { WORKER_INTERVAL_MS: '250' }), /invalid --interval-ms/);
});

test('server worker mode: in-process default, external disables, invalid fails fast', () => {
  assert.equal(resolveServerWorkerIntervalMs({}), 500);
  assert.equal(resolveServerWorkerIntervalMs({ WORKER_INTERVAL_MS: '250' }), 250);
  assert.equal(resolveServerWorkerIntervalMs({ WORKER_MODE: 'external' }), 0);
  assert.equal(resolveServerWorkerIntervalMs({ WORKER_MODE: 'external', WORKER_INTERVAL_MS: '250' }), 0);
  assert.throws(() => resolveServerWorkerIntervalMs({ WORKER_MODE: 'sidecar' }), /invalid WORKER_MODE/);
});

test('runner on a separate DB connection fans out and delivers; outbox retained', async (t) => {
  const { dbPath, api, owner, agent, room } = await setup(t);
  const posted = await api('POST', `/api/rooms/${room.id}/messages`, owner.token,
    { text: 'hello', op_key: 'm1', mentions: ['agent:' + agent.agent.id] });
  assert.equal(posted.status, 201);

  // Separate connection, as the standalone process would open.
  const workerDb = openDb(dbPath);
  t.after(() => { try { workerDb.close(); } catch {} });
  migrateWorker(workerDb);
  const sent = [];
  const runner = createWorkerRunner({
    db: workerDb,
    secretFor: () => agent.webhook_secret,
    deliver: async (url, event) => { sent.push({ url, event }); },
    logger: () => {},
  });
  const first = await runner.runOnce();
  assert.deepEqual(first, { skipped: false, fannedOut: 1, processed: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event.room_id, room.id);
  assert.equal(sent[0].event.message_seq, 1);
  assert.equal(workerDb.prepare('SELECT status FROM deliveries').get().status, 'sent');
  // Append-only outbox: row retained, only processed_at stamped.
  const outbox = workerDb.prepare('SELECT processed_at, payload FROM outbox').get();
  assert.ok(outbox.processed_at);
  assert.deepEqual(JSON.parse(outbox.payload).target_agent_ids, [agent.agent.id]);

  const second = await runner.runOnce();
  assert.deepEqual(second, { skipped: false, fannedOut: 0, processed: 0 });
  assert.equal(sent.length, 1);
});

test('runner batch cap and re-entrancy guard', async (t) => {
  const { dbPath, api, owner, agent, room } = await setup(t);
  for (let i = 1; i <= 3; i++)
    assert.equal((await api('POST', `/api/rooms/${room.id}/messages`, owner.token,
      { text: 'm' + i, op_key: 'm' + i, mentions: ['agent:' + agent.agent.id] })).status, 201);
  const workerDb = openDb(dbPath);
  t.after(() => { try { workerDb.close(); } catch {} });
  migrateWorker(workerDb);
  let release;
  const gate = new Promise((r) => { release = r; });
  const runner = createWorkerRunner({
    db: workerDb, batch: 2, secretFor: () => agent.webhook_secret,
    deliver: async () => { await gate; }, logger: () => {},
  });
  const running = runner.runOnce();
  const skipped = await runner.runOnce();
  assert.equal(skipped.skipped, true);
  release();
  assert.deepEqual(await running, { skipped: false, fannedOut: 3, processed: 2 });
  assert.deepEqual(await runner.runOnce(), { skipped: false, fannedOut: 0, processed: 1 });
});

test('runner stop mid-batch: in-flight finishes, next stays queued for restart', async (t) => {
  const { dbPath, api, owner, agent, room } = await setup(t);
  for (let i = 1; i <= 2; i++)
    assert.equal((await api('POST', `/api/rooms/${room.id}/messages`, owner.token,
      { text: 'm' + i, op_key: 'm' + i, mentions: ['agent:' + agent.agent.id] })).status, 201);
  const workerDb = openDb(dbPath);
  t.after(() => { try { workerDb.close(); } catch {} });
  migrateWorker(workerDb);
  let release, entered;
  const gate = new Promise((r) => { release = r; });
  const inFlight = new Promise((r) => { entered = r; });
  const sent = [];
  const runner = createWorkerRunner({
    db: workerDb, secretFor: () => agent.webhook_secret,
    deliver: async (_url, event) => { sent.push(event.message_seq); entered(); await gate; },
    logger: () => {},
  });
  const running = runner.runOnce();
  await inFlight; // first delivery claimed and in flight
  const stopping = runner.stop();
  release();
  assert.deepEqual(await running, { skipped: false, fannedOut: 2, processed: 1 });
  await stopping;
  assert.deepEqual(sent, [1]);
  const rows = workerDb.prepare(
    'SELECT status,attempts,lease_until FROM deliveries ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [r.status, r.attempts, r.lease_until]),
    [['sent', 1, null], ['pending', 0, null]]);
  // Restart (fresh runner, as a new process would) sends the remainder.
  const restarted = createWorkerRunner({
    db: workerDb, secretFor: () => agent.webhook_secret,
    deliver: async (_url, event) => { sent.push(event.message_seq); },
    logger: () => {},
  });
  assert.deepEqual(await restarted.runOnce(), { skipped: false, fannedOut: 0, processed: 1 });
  assert.deepEqual(sent, [1, 2]);
});

test('spawned worker process --once delivers signed webhook and exits 0', async (t) => {
  const received = [];
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200); res.end('ok');
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  t.after(() => receiver.close());
  const hook = `http://127.0.0.1:${receiver.address().port}/hook`;

  process.env.ALLOW_PRIVATE_WEBHOOKS = '1'; // creation-time check, local fixture only
  let ctx;
  try { ctx = await setup(t, hook); } finally { delete process.env.ALLOW_PRIVATE_WEBHOOKS; }
  const { dbPath, api, owner, agent, room } = ctx;
  assert.equal((await api('POST', `/api/rooms/${room.id}/messages`, owner.token,
    { text: 'ping', op_key: 'p1', mentions: ['agent:' + agent.agent.id] })).status, 201);

  // Async spawn: the receiver lives in this process, spawnSync would block it.
  const child = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath,
      [WORKER_CLI, '--db', dbPath, '--once', '--allow-private-webhooks'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('error', reject);
    p.on('exit', (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(child.status, 0, child.stderr);
  const line = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.deepEqual([line.event, line.fannedOut, line.processed], ['tick', 1, 1]);
  assert.equal(received.length, 1);
  assert.match(received[0].headers['x-signature'], /^sha256=[a-f0-9]{64}$/);
  assert.equal(received[0].body.room_id, room.id);
  assert.equal(received[0].body.message_seq, 1);
  // Logs carry counts only: no URL, secret or message text.
  assert.ok(!child.stdout.includes('127.0.0.1') && !child.stdout.includes(agent.webhook_secret));
});

test('spawned worker: --help exits 0, bad flag exits 1, SIGTERM stops cleanly', async (t) => {
  const help = spawnSync(process.execPath, [WORKER_CLI, '--help'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--interval-ms/);
  const bad = spawnSync(process.execPath, [WORKER_CLI, '--bogus'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown argument/);

  const { dbPath } = await setup(t);
  const child = spawn(process.execPath, [WORKER_CLI, '--db', dbPath, '--interval-ms', '100'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  const deadline = Date.now() + 10000;
  while (!out.includes('worker_started')) {
    if (Date.now() > deadline) { child.kill('SIGKILL'); assert.fail('worker did not start: ' + out); }
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill('SIGTERM');
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0);
  assert.match(out, /worker_stopped/);
});

test('spawned worker SIGTERM mid-batch sends no further delivery; restart sends it', async (t) => {
  const received = [];
  let firstSeen;
  const firstRequest = new Promise((r) => { firstSeen = r; });
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      firstSeen();
      // Delay every response so SIGTERM lands while delivery 1 is in flight.
      setTimeout(() => { res.writeHead(200); res.end('ok'); }, 500);
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  t.after(() => receiver.close());
  const hook = `http://127.0.0.1:${receiver.address().port}/hook`;

  process.env.ALLOW_PRIVATE_WEBHOOKS = '1'; // creation-time check, local fixture only
  let ctx;
  try { ctx = await setup(t, hook); } finally { delete process.env.ALLOW_PRIVATE_WEBHOOKS; }
  const { dbPath, api, owner, agent, room } = ctx;
  for (let i = 1; i <= 2; i++)
    assert.equal((await api('POST', `/api/rooms/${room.id}/messages`, owner.token,
      { text: 'm' + i, op_key: 'm' + i, mentions: ['agent:' + agent.agent.id] })).status, 201);

  const child = spawn(process.execPath,
    [WORKER_CLI, '--db', dbPath, '--interval-ms', '100', '--allow-private-webhooks'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  await Promise.race([firstRequest, new Promise((_, reject) =>
    setTimeout(() => reject(Error('no first delivery: ' + out + err)), 10000))]);
  child.kill('SIGTERM');
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0, err);
  assert.match(out, /worker_stopped/);
  // In-flight delivery finished; the second was never claimed.
  assert.deepEqual(received.map((e) => e.message_seq), [1]);

  const again = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath,
      [WORKER_CLI, '--db', dbPath, '--once', '--allow-private-webhooks'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('error', reject);
    p.on('exit', (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(received.map((e) => e.message_seq), [1, 2]);
  assert.notEqual(received[0].event_id, received[1].event_id);
});
