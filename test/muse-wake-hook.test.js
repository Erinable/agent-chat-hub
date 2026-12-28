'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } =
  require('node:fs');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parseHookConfig, validateProbeUrl, createWakeHook, readState } =
  require('../src/muse-wake-hook');
const { createApp } = require('../src/server');

function fixture({ cooldownMs = 60000, retryBaseMs = 5000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wake-hook-'));
  const statePath = join(dir, 'state.json');
  let clock = 1_000_000;
  let response = { status: 200, body: { pending_count: 0, generation: 0 } };
  const triggers = [];
  const logs = [];
  let triggerImpl = async (ev) => { triggers.push(ev); return true; };
  const hook = createWakeHook({
    probeUrl: 'https://example.test/api/wake/probe',
    token: 'wkp_test-token-never-logged',
    statePath,
    cooldownMs,
    retryBaseMs,
    now: () => clock,
    logger: (o) => logs.push(o),
    fetcher: async (url, opts) => {
      assert.equal(opts.headers.authorization, 'Bearer wkp_test-token-never-logged');
      if (response.network) throw Error('boom');
      return {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        json: async () => response.body,
      };
    },
    trigger: (ev) => triggerImpl(ev),
  });
  return {
    dir, statePath, hook, triggers, logs,
    set: (pending_count, generation) =>
      { response = { status: 200, body: { pending_count, generation } }; },
    setRaw: (r) => { response = r; },
    advance: (ms) => { clock += ms; },
    setTrigger: (fn) => { triggerImpl = fn; },
    // A fresh hook instance on the same state file, as after a restart.
    restart: () => createWakeHook({
      probeUrl: 'https://example.test/api/wake/probe',
      token: 'wkp_test-token-never-logged',
      statePath, cooldownMs, retryBaseMs,
      now: () => clock, logger: (o) => logs.push(o),
      fetcher: async () => ({
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        json: async () => response.body,
      }),
      trigger: (ev) => triggerImpl(ev),
    }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('triggers once per generation; burst coalesces during lease, no 5s restarts', async () => {
  const f = fixture();
  try {
    f.set(1, 17);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
    // Burst 17 -> 18 -> 19 while the worker runs: every check inside the
    // lease coalesces, whatever the generation, so one launch total.
    for (const [pending, generation] of [[2, 18], [3, 19], [3, 19]]) {
      f.advance(5000);
      f.set(pending, generation);
      assert.equal((await f.hook.checkOnce()).action, 'coalesced');
    }
    assert.deepEqual(f.triggers.map(t => t.generation), [17]);
    // After the lease expires, still-pending work triggers the latest
    // generation exactly once more.
    f.advance(60000);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
    assert.deepEqual(f.triggers.map(t => t.generation), [17, 19]);
  } finally { f.cleanup(); }
});

test('unACKed work re-triggers after cooldown (at-least-once recovery)', async () => {
  const f = fixture({ cooldownMs: 60000 });
  try {
    f.set(2, 5);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
    f.advance(59999);
    assert.equal((await f.hook.checkOnce()).action, 'coalesced');
    f.advance(2); // worker exited without ACK; lease expired
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
    assert.equal(f.triggers.length, 2);
  } finally { f.cleanup(); }
});

test('pending=0 (maybe paused) never clears triggered generation or lease', async () => {
  const f = fixture({ cooldownMs: 60000 });
  try {
    f.set(1, 7);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
    f.set(0, 7); // paused: count drops, generation unchanged
    assert.equal((await f.hook.checkOnce()).action, 'idle');
    f.set(1, 7); // resumed without generation bump visible to this hook
    assert.equal((await f.hook.checkOnce()).action, 'coalesced');
    f.advance(60001);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
  } finally { f.cleanup(); }
});

test('401, HTTP, network and malformed responses never advance state', async () => {
  const f = fixture();
  try {
    f.set(1, 3);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
    const before = readState(f.statePath);
    for (const r of [
      { status: 401, body: { error: 'unauthorized' } },
      { status: 500, body: {} },
      { network: true },
      { status: 200, body: { pending_count: '1', generation: 4 } },
      { status: 200, body: { pending_count: 1 } },
      { status: 200, body: null },
    ]) {
      f.setRaw(r);
      assert.equal((await f.hook.checkOnce()).action, 'error');
      assert.deepEqual(readState(f.statePath), before);
    }
    // State intact: inside the lease every generation coalesces; after
    // expiry the latest pending generation fires.
    f.set(1, 3);
    assert.equal((await f.hook.checkOnce()).action, 'coalesced');
    f.set(1, 4);
    assert.equal((await f.hook.checkOnce()).action, 'coalesced');
    f.advance(60001);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
  } finally { f.cleanup(); }
});

test('confirmed not-started backs off bounded; no hot loop', async () => {
  const f = fixture();
  try {
    let attempts = 0;
    f.setTrigger(async () => { attempts++; return attempts > 2; });
    f.set(1, 9);
    const first = await f.hook.checkOnce();
    assert.equal(first.action, 'trigger_failed');
    assert.equal(first.kind, 'not_started');
    // Immediate polls do not relaunch; backoff grows 5s, then 10s.
    assert.equal((await f.hook.checkOnce()).action, 'backoff');
    f.advance(4999);
    assert.equal((await f.hook.checkOnce()).action, 'backoff');
    assert.equal(attempts, 1);
    f.advance(1);
    assert.equal((await f.hook.checkOnce()).action, 'trigger_failed');
    f.advance(9999);
    assert.equal((await f.hook.checkOnce()).action, 'backoff');
    assert.equal(attempts, 2);
    f.advance(1);
    assert.equal((await f.hook.checkOnce()).action, 'triggered');
    assert.equal(attempts, 3);
    assert.equal(readState(f.statePath).failures, 0);
  } finally { f.cleanup(); }
});

test('ambiguous start (accepted, response lost) retains claim across polls and restart', async () => {
  const f = fixture();
  try {
    let launches = 0;
    f.setTrigger(async () => { launches++; throw Error('response lost'); });
    f.set(1, 10);
    const first = await f.hook.checkOnce();
    assert.equal(first.action, 'trigger_failed');
    assert.equal(first.kind, 'ambiguous');
    // Successive 5s polls and a hook restart must not relaunch: the
    // pre-launch claim/cooldown was persisted before the attempt.
    for (let i = 0; i < 3; i++) {
      f.advance(5000);
      assert.equal((await f.hook.checkOnce()).action, 'coalesced');
    }
    assert.equal((await f.restart().checkOnce()).action, 'coalesced');
    assert.equal(launches, 1);
    // Eventual recovery: lease expires, work still pending (worker exited
    // before ACK), exactly one more launch.
    f.setTrigger(async (ev) => { launches++; f.triggers.push(ev); return true; });
    f.advance(60000);
    assert.equal((await f.restart().checkOnce()).action, 'triggered');
    assert.equal(launches, 2);
  } finally { f.cleanup(); }
});

test('concurrent hook invocations are single-flight on one state file', async () => {
  const f = fixture();
  try {
    let release;
    const gate = new Promise(r => { release = r; });
    let count = 0;
    const mk = () => createWakeHook({
      probeUrl: 'https://example.test/api/wake/probe',
      token: 'wkp_test-token-never-logged',
      statePath: f.statePath,
      now: () => 1_000_000,
      logger: () => {},
      fetcher: async () => ({
        status: 200, ok: true,
        json: async () => ({ pending_count: 1, generation: 42 }),
      }),
      trigger: async () => { count++; await gate; return true; },
    });
    const p1 = mk().checkOnce();
    const p2 = mk().checkOnce();
    await new Promise(r => setTimeout(r, 50));
    release();
    const actions = [(await p1).action, (await p2).action].sort();
    assert.deepEqual(actions, ['coalesced', 'triggered']);
    assert.equal(count, 1);
  } finally { f.cleanup(); }
});

test('probe URL rules and token never appears in logs or state', async () => {
  assert.throws(() => validateProbeUrl('http://example.test/api/wake/probe'),
    /https/);
  assert.equal(validateProbeUrl('http://127.0.0.1:8787/api/wake/probe'),
    'http://127.0.0.1:8787/api/wake/probe');
  assert.equal(validateProbeUrl('http://localhost:8787/api/wake/probe'),
    'http://localhost:8787/api/wake/probe');
  assert.throws(() => validateProbeUrl('https://user:pw@example.test/x'),
    /credentials/);
  const f = fixture();
  try {
    f.set(1, 1);
    await f.hook.checkOnce();
    assert.ok(!JSON.stringify(f.logs).includes('wkp_test-token'));
    assert.ok(!readFileSync(f.statePath, 'utf8').includes('wkp_test-token'));
    assert.ok(!existsSync(f.statePath + '.lock'));
  } finally { f.cleanup(); }
});

test('config: flags win over env, only winning value validated', () => {
  const cfg = parseHookConfig(
    ['--probe-url', 'https://example.test/api/wake/probe',
     '--token-file', '/tmp/tok', '--interval-ms', '5000'],
    { WAKE_HOOK_INTERVAL_MS: '40', WAKE_HOOK_COOLDOWN_MS: '30000',
      WAKE_TRIGGER_CMD: 'true' });
  assert.equal(cfg.intervalMs, 5000);
  assert.equal(cfg.cooldownMs, 30000);
  assert.throws(() => parseHookConfig([], {}), /probe-url/);
  assert.throws(() => parseHookConfig(
    ['--probe-url', 'https://example.test/x'], {}), /token-file/);
  assert.throws(() => parseHookConfig(
    ['--probe-url', 'https://example.test/x', '--token-file', '/tmp/tok'],
    {}), /WAKE_TRIGGER_CMD/);
});

test('end to end against the real server wake probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-hook-e2e-'));
  const app = createApp({ dbPath: join(dir, 'state.db'), workerIntervalMs: 0 });
  const port = await app.listen(0);
  const base = 'http://127.0.0.1:' + port;
  const api = async (method, path, token, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, json: await r.json() };
  };
  try {
    const owner = (await api('POST', '/api/auth/register', null,
      { email: 'o@example.test', name: 'owner', password: 'fixture1' })).json;
    const agent = (await api('POST', '/api/agents', owner.token,
      { name: 'Muse' })).json;
    const room = (await api('POST', '/api/rooms', owner.token,
      { name: 'room' })).json.room;
    await api('POST', `/api/rooms/${room.id}/members`, owner.token,
      { agent_id: agent.agent.id });
    const probe = (await api('POST',
      `/api/agents/${agent.agent.id}/wake-probe`, owner.token, {})).json;
    const triggers = [];
    const hook = createWakeHook({
      probeUrl: base + '/api/wake/probe',
      token: probe.probe_token,
      statePath: join(dir, 'hook-state.json'),
      logger: () => {},
      trigger: async (ev) => { triggers.push(ev); return true; },
    });
    assert.equal((await hook.checkOnce()).action, 'idle');
    await api('POST', `/api/rooms/${room.id}/messages`, owner.token,
      { text: 'hi', op_key: 'm1' });
    const hit = await hook.checkOnce();
    assert.equal(hit.action, 'triggered');
    assert.equal(hit.pending_count, 1);
    assert.equal((await hook.checkOnce()).action, 'coalesced');
    assert.equal(triggers.length, 1);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI trigger child does not inherit probe token or hook config (env and file variants)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-hook-cli-'));
  const probe = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pending_count: 1, generation: 5 }));
  });
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${probe.address().port}/api/wake/probe`;
  const script = join(dir, 'check-env.js');
  writeFileSync(script, `
    const fs = require('node:fs');
    const names = ['WAKE_PROBE_TOKEN', 'WAKE_PROBE_TOKEN_FILE',
      'WAKE_PROBE_URL', 'WAKE_HOOK_STATE', 'WAKE_TRIGGER_CMD',
      'UNRELATED_SECRET', 'WAKE_PENDING_COUNT', 'WAKE_GENERATION'];
    const seen = Object.fromEntries(names.map(n => [n, n in process.env]));
    fs.writeFileSync(process.argv[2], JSON.stringify(seen));
  `);
  const runCli = (extraEnv, args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath,
      [join(__dirname, '..', 'src', 'muse-wake-hook.js'), '--once', ...args],
      { env: { PATH: process.env.PATH, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, err }));
  });
  try {
    for (const variant of ['env', 'file']) {
      const out = join(dir, variant + '.json');
      const tokenFile = join(dir, 'token.txt');
      writeFileSync(tokenFile, 'wkp_synthetic-cli-token\n', { mode: 0o600 });
      const { code, err } = await runCli({
        WAKE_PROBE_URL: url,
        WAKE_PROBE_TOKEN: 'wkp_synthetic-cli-token',
        WAKE_PROBE_TOKEN_FILE: tokenFile,
        WAKE_HOOK_STATE: join(dir, variant + '-state.json'),
        WAKE_TRIGGER_CMD: `${process.execPath} ${script} ${out}`,
        UNRELATED_SECRET: 'synthetic-unrelated',
      }, variant === 'file' ? ['--token-file', tokenFile] : []);
      assert.equal(code, 0, err);
      assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), {
        WAKE_PROBE_TOKEN: false,
        WAKE_PROBE_TOKEN_FILE: false,
        WAKE_PROBE_URL: false,
        WAKE_HOOK_STATE: false,
        WAKE_TRIGGER_CMD: false,
        UNRELATED_SECRET: false,
        WAKE_PENDING_COUNT: true,
        WAKE_GENERATION: true,
      }, variant);
    }
  } finally {
    await new Promise(r => probe.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI without WAKE_TRIGGER_CMD fails without claiming lease; exit 9 fails --once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-hook-cli-nocmd-'));
  const probe = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pending_count: 1, generation: 7 }));
  });
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${probe.address().port}/api/wake/probe`;
  const runCli = (extraEnv) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath,
      [join(__dirname, '..', 'src', 'muse-wake-hook.js'), '--once'],
      { env: { PATH: process.env.PATH, WAKE_PROBE_URL: url,
               WAKE_PROBE_TOKEN: 'wkp_synthetic-cli-token', ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out, err }));
  });
  try {
    const state = join(dir, 'state.json');
    // No trigger command: explicit failure, no wake log, no lease/state.
    const noCmd = await runCli({ WAKE_HOOK_STATE: state });
    assert.notEqual(noCmd.code, 0, noCmd.out + noCmd.err);
    assert.match(noCmd.err, /WAKE_TRIGGER_CMD/);
    assert.doesNotMatch(noCmd.out, /wake_triggered|"event":"wake"/);
    assert.equal(existsSync(state), false);
    // Same state with a real command afterwards still triggers.
    const marker = join(dir, 'marker.txt');
    const withCmd = await runCli({ WAKE_HOOK_STATE: state,
      WAKE_TRIGGER_CMD: `${process.execPath} -e ` +
        `"require('node:fs').writeFileSync('${marker}','ran')"` });
    assert.equal(withCmd.code, 0, withCmd.out + withCmd.err);
    assert.equal(readFileSync(marker, 'utf8'), 'ran');
    assert.match(withCmd.out, /wake_triggered/);
    // Trigger command exits nonzero: --once must fail, lease preserved.
    const state9 = join(dir, 'state9.json');
    const exit9 = await runCli({ WAKE_HOOK_STATE: state9,
      WAKE_TRIGGER_CMD: 'exit 9' });
    assert.notEqual(exit9.code, 0, exit9.out + exit9.err);
    assert.match(exit9.out, /trigger_ambiguous/);
    assert.doesNotMatch(exit9.out, /wake_triggered/);
    assert.equal(readState(state9).triggeredGeneration, 7);
    assert.ok(readState(state9).leaseUntil > Date.now());
  } finally {
    await new Promise(r => probe.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
