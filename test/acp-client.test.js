'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const {
  AcpClient, AcpTimeoutError, AcpExitError, PLATFORM_PROFILES, denyPermission,
} = require('../src/acp-client');

const FIXTURE = join(__dirname, 'fixtures', 'fake-acp-agent.js');

function client(opts = {}) {
  return new AcpClient({
    command: process.execPath,
    args: [FIXTURE],
    requestTimeoutMs: 5000,
    cancelGraceMs: 300,
    ...opts,
  });
}

test('initialize negotiates ACP v1 and session/new + prompt round-trip', async () => {
  const acp = client();
  try {
    const init = await acp.initialize();
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo.name, 'fake-acp-agent');
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    assert.match(sessionId, /^fake-session-/);
    const turn = await acp.prompt(sessionId, 'hi');
    assert.equal(turn.stopReason, 'end_turn');
    assert.equal(turn.text, 'hello world');
    assert.equal(turn.updates.length, 2);
    assert.equal(turn.sessionId, sessionId);
  } finally {
    await acp.close();
  }
});

test('unsupported protocol version from agent is rejected and child closed', async () => {
  const acp = client({ env: { FAKE_ACP_PROTOCOL_VERSION: '99' } });
  await assert.rejects(acp.initialize(), /unsupported ACP protocol version.*99/);
});

test('permission requests are denied by default (reject option selected)', async () => {
  const acp = client();
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turn = await acp.prompt(sessionId, '[permission] please');
    assert.equal(turn.text, 'permission:selected:deny');
  } finally {
    await acp.close();
  }
});

test('denyPermission falls back to cancelled when no reject option offered', () => {
  assert.deepEqual(
    denyPermission({ options: [{ optionId: 'a', kind: 'allow_once' }] }),
    { outcome: { outcome: 'cancelled' } },
  );
  assert.deepEqual(denyPermission({}), { outcome: { outcome: 'cancelled' } });
});

test('explicit permission policy is honoured but invalid answers degrade to cancelled', async () => {
  const allowing = client({
    onPermissionRequest: async () => ({ outcome: { outcome: 'selected', optionId: 'allow' } }),
  });
  try {
    const { sessionId } = await allowing.newSession({ cwd: __dirname });
    const turn = await allowing.prompt(sessionId, '[permission]');
    assert.equal(turn.text, 'permission:selected:allow');
  } finally {
    await allowing.close();
  }
  const bogus = client({
    onPermissionRequest: async () => ({ outcome: { outcome: 'selected', optionId: 'nope' } }),
  });
  try {
    const { sessionId } = await bogus.newSession({ cwd: __dirname });
    const turn = await bogus.prompt(sessionId, '[permission]');
    assert.equal(turn.text, 'permission:cancelled');
  } finally {
    await bogus.close();
  }
});

test('unadvertised client methods (fs/*) get method-not-found, never data', async () => {
  const acp = client();
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turn = await acp.prompt(sessionId, '[fs]');
    assert.match(turn.text, /-32601/);
  } finally {
    await acp.close();
  }
});

test('updates for other sessions are not attributed to the running turn', async () => {
  const seen = [];
  const acp = client({ onUpdate: (p) => seen.push(p.sessionId) });
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turn = await acp.prompt(sessionId, '[foreign]');
    assert.equal(turn.text, 'hello world');
    assert.ok(seen.includes('some-other-session'));
    assert.ok(turn.updates.every((u) => u.content.text !== 'not yours'));
  } finally {
    await acp.close();
  }
});

test('cancel ends a hanging turn with cancelled stop reason', async () => {
  const acp = client();
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turnPromise = acp.prompt(sessionId, '[hang]');
    await new Promise((r) => setTimeout(r, 100));
    acp.cancel(sessionId);
    const turn = await turnPromise;
    assert.equal(turn.stopReason, 'cancelled');
  } finally {
    await acp.close();
  }
});

test('prompt timeout cancels politely and reports the cancelled stop reason', async () => {
  const acp = client();
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    await assert.rejects(
      acp.prompt(sessionId, '[hang]', { timeoutMs: 150 }),
      (err) => err instanceof AcpTimeoutError && err.stopReason === 'cancelled',
    );
  } finally {
    await acp.close();
  }
});

test('agent ignoring cancel is terminated after the grace period', async () => {
  const acp = client();
  const { sessionId } = await acp.newSession({ cwd: __dirname });
  await assert.rejects(
    acp.prompt(sessionId, '[ignore-cancel]', { timeoutMs: 150 }),
    /ignored session\/cancel/,
  );
});

test('agent crash mid-turn rejects with exit info, later calls fail fast', async () => {
  const acp = client();
  const { sessionId } = await acp.newSession({ cwd: __dirname });
  await assert.rejects(
    acp.prompt(sessionId, '[crash]'),
    (err) => err instanceof AcpExitError && err.exit.code === 3,
  );
  await assert.rejects(acp.newSession({ cwd: __dirname }), AcpExitError);
});

test('concurrent prompt on the same session is rejected', async () => {
  const acp = client();
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const first = acp.prompt(sessionId, '[hang]');
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(acp.prompt(sessionId, 'again'), /active prompt turn/);
    acp.cancel(sessionId);
    await first;
  } finally {
    await acp.close();
  }
});

test('child closing stdin without exiting rejects controlled, parent survives', async () => {
  const acp = new AcpClient({
    command: process.execPath,
    args: ['-e', "require('node:fs').closeSync(0); process.stderr.write('fixture-ready\\n'); setTimeout(() => {}, 10000);"],
    requestTimeoutMs: 5000,
  });
  acp.start();
  // Wait for the child to actually close fd 0 instead of guessing based
  // on startup latency, which varies under parallel CI load.
  await new Promise((resolve,reject)=>{
    let seen='';
    const timer=setTimeout(()=>{acp.child.stderr.off('data',onData);reject(Error('fixture did not become ready'));},5000);
    function onData(chunk){seen+=chunk;if(seen.includes('fixture-ready')){clearTimeout(timer);acp.child.stderr.off('data',onData);resolve();}}
    acp.child.stderr.on('data',onData);
  });
  await assert.rejects(
    acp.initialize(),
    (err) => err instanceof AcpExitError && /transport failed \(stdin/.test(err.message),
  );
  // Child is terminated by the teardown, not left lingering.
  const deadline = Date.now() + 3000;
  while (acp.child.exitCode === null && acp.child.signalCode === null
    && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(acp.child.exitCode !== null || acp.child.signalCode !== null);
  await assert.rejects(acp.initialize(), AcpExitError);
});

test('oversized protocol frame without newline tears down controlled', async () => {
  const errors = [];
  const acp = new AcpClient({
    command: process.execPath,
    args: ['-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024)); setTimeout(() => {}, 10000);"],
    requestTimeoutMs: 5000,
    onProtocolError: (e) => errors.push(e.kind),
  });
  await assert.rejects(acp.initialize(), AcpExitError);
  assert.ok(errors.includes('frame-too-large'));
});

test('foreign-session permission never reaches the policy, answered cancelled', async () => {
  let policyCalls = 0;
  const acp = client({
    onPermissionRequest: async () => {
      policyCalls += 1;
      return { outcome: { outcome: 'selected', optionId: 'allow' } };
    },
  });
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turn = await acp.prompt(sessionId, '[foreign-permission]');
    assert.equal(turn.text, 'permission:cancelled');
    assert.equal(policyCalls, 0);
  } finally {
    await acp.close();
  }
});

test('permission arriving after cancel is cancelled without the policy', async () => {
  let policyCalls = 0;
  const acp = client({
    onPermissionRequest: async () => {
      policyCalls += 1;
      return { outcome: { outcome: 'selected', optionId: 'allow' } };
    },
  });
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turnPromise = acp.prompt(sessionId, '[hang-then-permission]');
    await new Promise((r) => setTimeout(r, 100));
    acp.cancel(sessionId);
    const turn = await turnPromise;
    assert.equal(turn.stopReason, 'cancelled');
    assert.equal(turn.text, 'working…permission:cancelled');
    assert.equal(policyCalls, 0);
  } finally {
    await acp.close();
  }
});

test('async policy resolving after cancel cannot upgrade the cancelled answer', async () => {
  let resolvePolicy;
  let policyStarted;
  const started = new Promise((r) => { policyStarted = r; });
  const acp = client({
    onPermissionRequest: () => {
      policyStarted();
      return new Promise((resolve) => { resolvePolicy = resolve; });
    },
  });
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turnPromise = acp.prompt(sessionId, '[permission]');
    await started;
    acp.cancel(sessionId);
    // Policy answers allow only after cancellation already replied.
    resolvePolicy({ outcome: { outcome: 'selected', optionId: 'allow' } });
    const turn = await turnPromise;
    assert.equal(turn.text, 'permission:cancelled');
  } finally {
    await acp.close();
  }
});

test('async policy resolving after turn end is answered cancelled, not allow', async () => {
  let resolvePolicy;
  let policyStarted;
  const started = new Promise((r) => { policyStarted = r; });
  const updates = [];
  const acp = client({
    onUpdate: (p) => updates.push(p.update),
    onPermissionRequest: () => {
      policyStarted();
      return new Promise((resolve) => { resolvePolicy = resolve; });
    },
  });
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turn = await acp.prompt(sessionId, '[late-permission]');
    assert.equal(turn.stopReason, 'end_turn');
    await started;
    resolvePolicy({ outcome: { outcome: 'selected', optionId: 'allow' } });
    const deadline = Date.now() + 3000;
    let late = null;
    while (!late && Date.now() < deadline) {
      late = updates.find((u) => u && u.content
        && typeof u.content.text === 'string'
        && u.content.text.startsWith('late-'));
      if (!late) await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(late, 'fixture should report the late permission outcome');
    assert.equal(late.content.text, 'late-permission:cancelled');
  } finally {
    await acp.close();
  }
});


test('same-chunk permission after end_turn never reaches the policy', async () => {
  let policyCalls = 0;
  const updates = [];
  const acp = client({
    onUpdate: (p) => updates.push(p.update),
    // Synchronous explicit allow: the exact policy shape that leaked
    // selected:allow when the turn only ended in prompt()'s finally.
    onPermissionRequest: () => {
      policyCalls += 1;
      return { outcome: { outcome: 'selected', optionId: 'allow' } };
    },
  });
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    const turn = await acp.prompt(sessionId, '[same-chunk-permission]');
    assert.equal(turn.stopReason, 'end_turn');
    const deadline = Date.now() + 3000;
    let late = null;
    while (!late && Date.now() < deadline) {
      late = updates.find((u) => u && u.content
        && typeof u.content.text === 'string'
        && u.content.text.startsWith('same-chunk-'));
      if (!late) await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(late, 'fixture should report the same-chunk permission outcome');
    assert.equal(late.content.text, 'same-chunk-permission:cancelled');
    assert.equal(policyCalls, 0);
  } finally {
    await acp.close();
  }
});

test('same-chunk permission after prompt error never reaches the policy', async () => {
  let policyCalls = 0;
  const updates = [];
  const acp = client({
    onUpdate: (p) => updates.push(p.update),
    onPermissionRequest: () => {
      policyCalls += 1;
      return { outcome: { outcome: 'selected', optionId: 'allow' } };
    },
  });
  try {
    const { sessionId } = await acp.newSession({ cwd: __dirname });
    await assert.rejects(
      acp.prompt(sessionId, '[same-chunk-permission-error]'),
      /session\/prompt failed: prompt failed/,
    );
    const deadline = Date.now() + 3000;
    let late = null;
    while (!late && Date.now() < deadline) {
      late = updates.find((u) => u && u.content
        && typeof u.content.text === 'string'
        && u.content.text.startsWith('same-chunk-'));
      if (!late) await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(late, 'fixture should report the same-chunk permission outcome');
    assert.equal(late.content.text, 'same-chunk-permission:cancelled');
    assert.equal(policyCalls, 0);
  } finally {
    await acp.close();
  }
});

test('platform profiles record documented launch commands, unverified', () => {
  assert.deepEqual(PLATFORM_PROFILES.fx.args, ['acp']);
  assert.equal(PLATFORM_PROFILES.kiro.command, 'kiro-cli');
  assert.deepEqual(PLATFORM_PROFILES.cline.args, ['--acp']);
  assert.equal(PLATFORM_PROFILES.antigravity.command, 'agy');
  for (const profile of Object.values(PLATFORM_PROFILES)) {
    assert.equal(profile.status, 'documented-not-verified');
  }
});
