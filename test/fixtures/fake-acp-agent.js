'use strict';
/**
 * Original fake ACP agent used only by test/acp-client.test.js.
 * Speaks newline-delimited JSON-RPC 2.0 on stdio per ACP v1 shapes.
 * Behaviour is driven by markers in the prompt text so one fixture can
 * cover the adapter's paths without any real model or platform binary:
 *   [permission]  ask session/request_permission, then report the outcome
 *   [hang]        never finish until session/cancel, then stopReason cancelled
 *   [ignore-cancel] never finish and ignore session/cancel
 *   [crash]       exit(3) mid-turn
 *   [foreign]     emit an update for a different sessionId first
 *   [foreign-permission] ask permission for a foreign sessionId mid-turn
 *   [late-permission] ask permission, end the turn at once, then report
 *                     the permission outcome as a later update
 *   [same-chunk-permission] one stdout write: prompt end_turn result
 *                     frame + same-session permission request frame;
 *                     report the permission outcome as a later update
 *   [same-chunk-permission-error] same, but prompt frame is an error
 *   [hang-then-permission] hang; on session/cancel ask permission for
 *                     the same session, then finish cancelled
 * Env: FAKE_ACP_PROTOCOL_VERSION overrides the initialize response version.
 */
const readline = require('node:readline');

const rl = readline.createInterface({ input: process.stdin });
let sessionSeq = 0;
let nextAgentId = 1000;
const pendingPermissions = new Map();
let hangingPromptId = null;
let hangingSessionId = null;
let permissionAfterCancel = false;

function askPermission(sessionId, done) {
  const permId = nextAgentId++;
  pendingPermissions.set(permId, done);
  send({
    jsonrpc: '2.0',
    id: permId,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 'tc-1', title: 'Run a command', kind: 'execute', status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
}
function permissionFrame(sessionId, done) {
  const permId = nextAgentId++;
  pendingPermissions.set(permId, done);
  return `${JSON.stringify({
    jsonrpc: '2.0',
    id: permId,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 'tc-1', title: 'Run a command', kind: 'execute', status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
      ],
    },
  })}\n`;
}
function outcomeText(result) {
  const outcome = result && result.outcome;
  return `permission:${outcome ? outcome.outcome : 'none'}`
    + `${outcome && outcome.optionId ? `:${outcome.optionId}` : ''}`;
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function update(sessionId, upd) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: upd } });
}
function chunk(sessionId, text, messageId) {
  update(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(messageId ? { messageId } : {}),
  });
}

rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Responses to agent-initiated requests (permission).
  if (msg.id !== undefined && msg.method === undefined
    && pendingPermissions.has(msg.id)) {
    const done = pendingPermissions.get(msg.id);
    pendingPermissions.delete(msg.id);
    done(msg.result !== undefined ? msg.result : msg.error);
    return;
  }

  if (msg.method === 'initialize') {
    const version = process.env.FAKE_ACP_PROTOCOL_VERSION
      ? Number(process.env.FAKE_ACP_PROTOCOL_VERSION)
      : msg.params.protocolVersion;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: version,
        agentCapabilities: { loadSession: false },
        agentInfo: { name: 'fake-acp-agent', version: '0.0.0' },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionSeq += 1;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: `fake-session-${sessionSeq}` },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (hangingPromptId !== null && !process.env.FAKE_ACP_IGNORE_CANCEL) {
      const id = hangingPromptId;
      const sessionId = hangingSessionId;
      hangingPromptId = null;
      hangingSessionId = null;
      if (permissionAfterCancel) {
        permissionAfterCancel = false;
        // Late permission request arriving only after cancellation.
        askPermission(sessionId, (result) => {
          chunk(sessionId, outcomeText(result), 'm-perm-late-cancel');
          send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        });
      } else {
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      }
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const { sessionId, prompt } = msg.params;
    const text = (prompt || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');

    if (text.includes('[crash]')) {
      chunk(sessionId, 'about to crash', 'm-crash');
      process.stderr.write('fake agent crashing on purpose\n');
      process.exit(3);
    }
    if (text.includes('[hang-then-permission]')) {
      hangingPromptId = msg.id;
      hangingSessionId = sessionId;
      permissionAfterCancel = true;
      chunk(sessionId, 'working…', 'm-hang');
      return;
    }
    if (text.includes('[hang]') || text.includes('[ignore-cancel]')) {
      if (text.includes('[ignore-cancel]')) process.env.FAKE_ACP_IGNORE_CANCEL = '1';
      hangingPromptId = msg.id;
      hangingSessionId = sessionId;
      chunk(sessionId, 'working…', 'm-hang');
      return;
    }
    if (text.includes('[foreign]')) {
      chunk('some-other-session', 'not yours', 'm-foreign');
    }
    if (text.includes('[foreign-permission]')) {
      askPermission('foreign-session', (result) => {
        chunk(sessionId, outcomeText(result), 'm-perm-foreign');
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      return;
    }
    if (text.includes('[late-permission]')) {
      askPermission(sessionId, (result) => {
        chunk(sessionId, `late-${outcomeText(result)}`, 'm-perm-late');
      });
      // End the turn immediately, before the permission answer arrives.
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('[same-chunk-permission-error]')) {
      const perm = permissionFrame(sessionId, (result) => {
        chunk(sessionId, `same-chunk-${outcomeText(result)}`, 'm-perm-same-chunk');
      });
      // One write, two frames: prompt error, then permission request.
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'prompt failed' } })}\n${perm}`,
      );
      return;
    }
    if (text.includes('[same-chunk-permission]')) {
      const perm = permissionFrame(sessionId, (result) => {
        chunk(sessionId, `same-chunk-${outcomeText(result)}`, 'm-perm-same-chunk');
      });
      // One write, two frames: end_turn result, then permission request
      // for the same session. The client must already treat the turn
      // as ended when it parses the second frame.
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n${perm}`,
      );
      return;
    }
    if (text.includes('[permission]')) {
      askPermission(sessionId, (result) => {
        chunk(sessionId, outcomeText(result), 'm-perm');
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      return;
    }
    if (text.includes('[fs]')) {
      const fsId = nextAgentId++;
      pendingPermissions.set(fsId, () => {});
      // Reuse the response slot to observe the client's error reply.
      pendingPermissions.set(fsId, (result) => {
        chunk(sessionId, `fs-result:${JSON.stringify(result)}`, 'm-fs');
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        jsonrpc: '2.0',
        id: fsId,
        method: 'fs/read_text_file',
        params: { sessionId, path: '/etc/hostname' },
      });
      return;
    }
    chunk(sessionId, 'hello ', 'm-1');
    chunk(sessionId, 'world', 'm-1');
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
