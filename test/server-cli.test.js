'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork, execFile, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { mkdtempSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { createApp } = require('../src/server');

const root = join(__dirname, '..');
const serverCli = join(root, 'src', 'server.js');
const workerCli = join(root, 'src', 'worker-process.js');
const report = join(__dirname, 'fixtures', 'report-cli-socket.js');
const run = promisify(execFile);

function disposable(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-cli-'));
  if (t) t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, dbPath: join(dir, 'state.db') };
}

async function startCli(t, bindHost) {
  const { dir, dbPath } = disposable();
  const env = {
    DB_PATH: dbPath, PORT: '0', WORKER_MODE: 'external',
    ALLOW_PRIVATE_WEBHOOKS: '1',
    ...(bindHost === undefined ? {} : { BIND_HOST: bindHost }),
  };
  const child = fork(serverCli, [], { cwd: root, env, execArgv: ['--require', report], silent: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  const addr = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('CLI did not bind within 10s')), 10000);
    function finish(fn, value) { clearTimeout(timeout); fn(value); }
    child.once('message', value => finish(resolve, value));
    child.once('error', err => finish(reject, err));
    child.once('exit', code => finish(reject, Error('CLI exited ' + code + ': ' + stderr)));
  });
  const urlHost = addr.family === 'IPv6' ? '[' + addr.address + ']' : addr.address;
  const expected = 'listening on http://' + urlHost + ':' + addr.port;
  if (!stdout.includes(expected)) {
    await new Promise((resolve, reject) => {
      const check = () => { if (stdout.includes(expected)) finish(resolve); };
      const finish = (fn, value) => {
        clearTimeout(timer);
        child.stdout.off('data', check);
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, Error('missing actual-address startup log')), 5000);
      child.stdout.on('data', check);
      check();
    });
  }
  return { addr, env, stdout: () => stdout };
}

test('createApp.listen defaults to the actual IPv4 loopback socket', async t => {
  const app = createApp({ dbPath: ':memory:', workerIntervalMs: 0 });
  t.after(() => app.close());
  const port = await app.listen(0);
  assert.deepEqual(app.server.address(), { address: '127.0.0.1', family: 'IPv4', port });
});

test('normal CLI binds IPv4 loopback; web UI and separate delivery worker share the temp DB', async t => {
  const received = [];
  const receiver = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end('ok');
  });
  await new Promise((resolve, reject) => {
    receiver.once('error', reject);
    receiver.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  const { addr, env, stdout } = await startCli(t);
  assert.equal(addr.address, '127.0.0.1');
  assert.equal(addr.family, 'IPv4');
  assert.ok(addr.port > 0);
  const origin = 'http://127.0.0.1:' + addr.port;
  const ui = await fetch(origin + '/');
  assert.equal(ui.status, 200);
  assert.match(ui.headers.get('content-type'), /text\/html/);
  assert.match(await ui.text(), /Agent Chat Prototype/);
  assert.ok(stdout().includes('listening on ' + origin));
  async function post(path, body, token) {
    const resp = await fetch(origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal(resp.status, 201, path);
    return resp.json();
  }
  const owner = await post('/api/auth/register', { email: 'local@example.test', name: 'local', password: 'local-fixture' });
  const { agent } = await post('/api/agents', { name: 'fixture', webhook_url: 'http://127.0.0.1:' + receiver.address().port + '/hook' }, owner.token);
  const { room } = await post('/api/rooms', { name: 'local test' }, owner.token);
  await post('/api/rooms/' + room.id + '/members', { agent_id: agent.id }, owner.token);
  await post('/api/rooms/' + room.id + '/messages', { text: 'fixture', mentions: ['agent:' + agent.id], op_key: 'local-one' }, owner.token);
  assert.equal(received.length, 0, 'external mode: no in-process delivery');
  const worker = await run(process.execPath, [workerCli, '--once', '--allow-private-webhooks'], { env, cwd: root, timeout: 10000 });
  const tick = JSON.parse(worker.stdout.trim().split('\n').at(-1));
  assert.deepEqual([tick.event, tick.fannedOut, tick.processed], ['tick', 1, 1]);
  assert.equal(received.length, 1);
  assert.equal(received[0].room_id, room.id);
  assert.equal(received[0].message_seq, 1);
});

test('explicit IPv6 loopback CLI override is honored when supported', async t => {
  const probe = net.createServer();
  try {
    probe.listen(0, '::1');
    await once(probe, 'listening');
  } catch (err) {
    if (['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'].includes(err.code)) return t.skip('IPv6 loopback unavailable');
    throw err;
  }
  await new Promise(resolve => probe.close(resolve));
  const { addr, stdout } = await startCli(t, '::1');
  assert.equal(addr.address, '::1');
  assert.equal(addr.family, 'IPv6');
  const origin = 'http://[::1]:' + addr.port;
  const status = await new Promise((resolve, reject) => {
    const request = http.get(origin + '/', { agent: false }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
  });
  assert.equal(status, 200);
  assert.ok(stdout().includes('listening on ' + origin));
});

test('invalid or empty BIND_HOST fails before creating a database', t => {
  const { dbPath } = disposable(t);
  for (const host of ['', 'localhost', '  ']) {
    const result = spawnSync(process.execPath, [serverCli], {
      cwd: root, env: { DB_PATH: dbPath, PORT: '0', BIND_HOST: host },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid BIND_HOST/);
    assert.equal(existsSync(dbPath), false);
  }
});
