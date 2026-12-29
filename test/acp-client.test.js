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

test('platform profiles record documented launch commands, unverified', () => {
  assert.deepEqual(PLATFORM_PROFILES.fx.args, ['acp']);
  assert.equal(PLATFORM_PROFILES.kiro.command, 'kiro-cli');
  assert.deepEqual(PLATFORM_PROFILES.cline.args, ['--acp']);
  assert.equal(PLATFORM_PROFILES.antigravity.command, 'agy');
  for (const profile of Object.values(PLATFORM_PROFILES)) {
    assert.equal(profile.status, 'documented-not-verified');
  }
});
