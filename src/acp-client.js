'use strict';
/**
 * Independent ACP (Agent Client Protocol) v1 client adapter.
 *
 * Original implementation written against the public ACP v1 specification
 * (https://agentclientprotocol.com/protocol/v1/overview). It drives an
 * ACP-speaking agent subprocess over stdio using newline-delimited
 * JSON-RPC 2.0: `initialize` -> `session/new` -> `session/prompt`, with
 * `session/update` notifications, agent-initiated
 * `session/request_permission` requests, and `session/cancel`.
 *
 * Safety defaults (this adapter is meant to sit behind the hub, where no
 * human is watching a terminal):
 * - Permission requests are DENIED by default: a `reject_once` /
 *   `reject_always` option is selected when offered, otherwise the
 *   `cancelled` outcome is returned. A caller may supply an explicit
 *   `onPermissionRequest` policy; its answer is validated against the
 *   offered options and anything unrecognised degrades to `cancelled`,
 *   never to approval.
 * - No client capabilities are advertised (no fs, no terminal), and any
 *   agent-initiated request other than `session/request_permission` is
 *   answered with JSON-RPC -32601 (method not found).
 * - The child gets a minimal allowlisted environment (PATH/HOME/locale/
 *   TZ/TMPDIR) plus caller-supplied extras; hub secrets in the parent
 *   env are not inherited. stderr is captured into a bounded tail for
 *   diagnostics and never forwarded to the protocol stream.
 * - One active prompt turn per session; updates are correlated by
 *   `sessionId`, and updates for other sessions are surfaced via
 *   `onUpdate` but never attributed to the running turn.
 * - Prompt timeout sends `session/cancel` first and waits a short grace
 *   period for the agent's `cancelled` stop reason before giving up and
 *   terminating the child. Pending permission requests for a cancelled
 *   session are answered with the `cancelled` outcome, as ACP requires.
 * - Permission policy is consulted ONLY for a request that arrives
 *   inside a known session's active, non-cancelled prompt turn, and the
 *   turn is re-checked after an async policy resolves: foreign/unknown
 *   sessions, requests between turns, and late requests after cancel or
 *   turn end are answered `cancelled` without calling the policy, so an
 *   explicit allow can never leak outside the turn it was granted in.
 *   The turn is closed synchronously when its prompt response/error
 *   frame is handled (before the promise settles), so a permission
 *   request arriving in the same stdout chunk after end_turn is
 *   already outside the turn.
 * - Transport failures are contained: an asynchronous stdin error
 *   (e.g. EPIPE when the agent closes its stdin but keeps running)
 *   rejects pending requests and terminates the child instead of
 *   crashing the parent with an unhandled stream error. Protocol
 *   frames are size-bounded, and raw child stderr is kept out of public
 *   error messages.
 *
 * Platform profiles below only record the documented launch commands for
 * fx / Kiro CLI / Cline / Antigravity CLI. They are NOT evidence that any
 * of those platforms has been run against this adapter; see
 * docs/acp-adapter.md for the version boundaries.
 */
const { spawn } = require('node:child_process');

const PROTOCOL_VERSION = 1;
// Upper bound for one newline-delimited protocol frame (and for the
// not-yet-terminated receive buffer). A peer that never sends '\n'
// must not grow parent memory without limit.
const MAX_FRAME_BYTES = 1024 * 1024;

const PLATFORM_PROFILES = Object.freeze({
  fx: Object.freeze({
    platform: 'fx',
    command: 'fx',
    args: Object.freeze(['acp']),
    status: 'documented-not-verified',
    note: 'ACP server via `fx acp`; provider auth/model selection stay in fx config. Not run against this adapter.',
  }),
  kiro: Object.freeze({
    platform: 'Kiro CLI',
    command: 'kiro-cli',
    args: Object.freeze(['acp']),
    status: 'documented-not-verified',
    note: '`kiro-cli acp` is the documented native ACP entry; some builds expose engine/auth flags (e.g. --agent-engine, --auth-method) whose availability is version-dependent. Not run against this adapter.',
  }),
  cline: Object.freeze({
    platform: 'Cline',
    command: 'cline',
    args: Object.freeze(['--acp']),
    status: 'documented-not-verified',
    note: '`cline --acp` starts the ACP server instead of the interactive UI. Not run against this adapter.',
  }),
  antigravity: Object.freeze({
    platform: 'Antigravity CLI',
    command: 'agy',
    args: Object.freeze(['acp']),
    status: 'documented-not-verified',
    note: '`agy acp` reported from Antigravity CLI 1.4.11+; older builds have no ACP entry. Not run against this adapter.',
  }),
});

class AcpError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AcpError';
    if (code !== undefined) this.code = code;
  }
}
class AcpTimeoutError extends AcpError {
  constructor(message) { super(message); this.name = 'AcpTimeoutError'; }
}
class AcpExitError extends AcpError {
  constructor(message, exit) {
    super(message);
    this.name = 'AcpExitError';
    this.exit = exit;
  }
}

const ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR'];

function childEnv(extra) {
  const env = {};
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return Object.assign(env, extra || {});
}

/** Default permission policy: deny. Prefer an explicit reject option. */
function denyPermission(params) {
  const options = Array.isArray(params && params.options) ? params.options : [];
  const reject = options.find((o) => o && o.kind === 'reject_once')
    || options.find((o) => o && o.kind === 'reject_always');
  if (reject && typeof reject.optionId === 'string') {
    return { outcome: { outcome: 'selected', optionId: reject.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

class AcpClient {
  constructor({
    command,
    args = [],
    cwd,
    env,
    clientInfo = { name: 'agent-chat-hub', title: 'Agent Chat Hub', version: '0.1.0' },
    onUpdate = null,
    onPermissionRequest = null,
    onProtocolError = null,
    requestTimeoutMs = 30000,
    cancelGraceMs = 1000,
    spawnImpl = spawn,
  } = {}) {
    if (!command || typeof command !== 'string') {
      throw new AcpError('AcpClient requires a command');
    }
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.clientInfo = clientInfo;
    this.onUpdate = onUpdate;
    this.onPermissionRequest = onPermissionRequest;
    this.onProtocolError = onProtocolError;
    this.requestTimeoutMs = requestTimeoutMs;
    this.cancelGraceMs = cancelGraceMs;
    this.spawnImpl = spawnImpl;

    this.child = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, reject, method, timer}
    this.sessions = new Map(); // sessionId -> {activeTurn: object|null}
    this.pendingPermissions = new Map(); // rpc id -> {sessionId, respond}
    this.stderrTail = '';
    this.exitInfo = null;
    this.initialized = null;
    this.buffer = '';
    this.closing = false;
  }

  start() {
    if (this.child) return this;
    const child = this.spawnImpl(this.command, this.args, {
      cwd: this.cwd,
      env: childEnv(this.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onData(chunk));
    child.stdout.on('error', (err) => this.#onTransportError('stdout', err));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4096);
    });
    child.stderr.on('error', (err) => this.#onTransportError('stderr', err));
    // A child that closes its stdin but keeps running makes the next
    // write fail asynchronously with EPIPE; without this handler that
    // is an unhandled stream 'error' and crashes the parent process.
    child.stdin.on('error', (err) => this.#onTransportError('stdin', err));
    child.on('error', (err) => this.#onExit(null, null, err));
    child.on('exit', (code, signal) => this.#onExit(code, signal, null));
    return this;
  }

  /**
   * Controlled teardown for a broken stdio transport: reject every
   * pending request, drop pending permissions, and terminate the
   * child so it cannot linger holding a half-open protocol. Raw child
   * stderr is deliberately not copied into the public error message.
   */
  #onTransportError(stream, err) {
    if (this.exitInfo || this.closing) return;
    const detail = err ? String(err.code || err.message || err) : 'unknown';
    this.exitInfo = { code: null, signal: null, error: `${stream}: ${detail}` };
    const failure = new AcpExitError(
      `ACP agent transport failed (${stream} ${detail})`,
      this.exitInfo,
    );
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      this.#closeTurn(entry);
      entry.reject(failure);
    }
    this.pending.clear();
    this.pendingPermissions.clear();
    if (this.child) {
      try { this.child.kill('SIGTERM'); } catch { /* already gone */ }
      const hard = setTimeout(() => {
        try { this.child.kill('SIGKILL'); } catch { /* gone */ }
      }, 500);
      if (hard.unref) hard.unref();
    }
  }

  #onExit(code, signal, err) {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal, error: err ? String(err.message || err) : null };
    const failure = new AcpExitError(
      `ACP agent exited (code=${code} signal=${signal})`,
      this.exitInfo,
    );
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      this.#closeTurn(entry);
      entry.reject(failure);
    }
    this.pending.clear();
    this.pendingPermissions.clear();
  }

  #onData(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_FRAME_BYTES
      && this.buffer.indexOf('\n') < 0) {
      this.buffer = '';
      if (this.onProtocolError) {
        this.onProtocolError({ kind: 'frame-too-large', limit: MAX_FRAME_BYTES });
      }
      this.#onTransportError('stdout', new Error('protocol frame exceeds size limit'));
      return;
    }
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      if (Buffer.byteLength(this.buffer.slice(0, idx), 'utf8') > MAX_FRAME_BYTES) {
        this.buffer = '';
        if (this.onProtocolError) {
          this.onProtocolError({ kind: 'frame-too-large', limit: MAX_FRAME_BYTES });
        }
        this.#onTransportError('stdout', new Error('protocol frame exceeds size limit'));
        return;
      }
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        if (this.onProtocolError) this.onProtocolError({ kind: 'malformed-line', line });
        continue;
      }
      this.#onMessage(msg);
    }
  }

  #onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const isResponse = msg.id !== undefined && msg.id !== null
      && (Object.prototype.hasOwnProperty.call(msg, 'result')
        || Object.prototype.hasOwnProperty.call(msg, 'error'))
      && msg.method === undefined;
    if (isResponse) {
      const entry = this.pending.get(msg.id);
      if (!entry) {
        if (this.onProtocolError) this.onProtocolError({ kind: 'unknown-response-id', id: msg.id });
        return;
      }
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      // Close the logical turn synchronously at the wire boundary,
      // before settling the promise: #onData may parse further
      // frames from the same chunk before prompt()'s finally runs,
      // and a same-session permission request after end_turn must
      // already see the turn as ended (policy never consulted).
      this.#closeTurn(entry);
      if (msg.error) {
        entry.reject(new AcpError(
          `ACP ${entry.method} failed: ${msg.error.message || 'error'}`,
          msg.error.code,
        ));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null) {
        this.#onAgentRequest(msg);
      } else {
        this.#onNotification(msg);
      }
    }
  }

  /**
   * Synchronously end the turn bound to a pending prompt entry and
   * cancel its outstanding permission requests. Idempotent; safe to
   * call again from prompt()'s finally path.
   */
  #closeTurn(entry) {
    const turn = entry && entry.turn;
    if (!turn) return;
    turn.ended = true;
    const session = this.sessions.get(entry.sessionId);
    if (session && session.activeTurn === turn) session.activeTurn = null;
    for (const pending of [...this.pendingPermissions.values()]) {
      if (pending.sessionId === entry.sessionId) {
        pending.respond({ outcome: { outcome: 'cancelled' } });
      }
    }
  }

  #onNotification(msg) {
    if (msg.method !== 'session/update') return;
    const params = msg.params || {};
    const session = this.sessions.get(params.sessionId);
    if (session && session.activeTurn) {
      session.activeTurn.updates.push(params.update);
    }
    if (this.onUpdate) this.onUpdate(params);
  }

  #onAgentRequest(msg) {
    if (msg.method === 'session/request_permission') {
      const params = msg.params || {};
      let answered = false;
      const respond = (result) => {
        if (answered) return;
        answered = true;
        this.pendingPermissions.delete(msg.id);
        this.#write({ jsonrpc: '2.0', id: msg.id, result });
      };
      // The policy may only speak for a request inside a known
      // session's active, non-cancelled turn. Foreign/unknown
      // sessions, requests between turns, and late requests after
      // cancel or turn end are cancelled without consulting it, so
      // an explicit allow can never be granted outside its turn.
      const session = this.sessions.get(params.sessionId);
      const turn = session ? session.activeTurn : null;
      if (!turn || turn.cancelled || turn.ended) {
        respond({ outcome: { outcome: 'cancelled' } });
        return;
      }
      this.pendingPermissions.set(msg.id, { sessionId: params.sessionId, respond });
      (async () => {
        let result;
        if (this.onPermissionRequest) {
          try {
            result = await this.onPermissionRequest(params);
          } catch {
            result = null;
          }
          // Re-check after the async policy resolves: if the turn was
          // cancelled or ended meanwhile, its answer no longer counts
          // (cancel() may already have answered `cancelled`; respond
          // is idempotent, so this cannot double-answer either).
          if (turn.cancelled || turn.ended || session.activeTurn !== turn) {
            respond({ outcome: { outcome: 'cancelled' } });
            return;
          }
          result = this.#validatePermissionResult(result, params);
        } else {
          result = denyPermission(params);
        }
        respond(result);
      })();
      return;
    }
    // No fs/terminal/etc. capability was advertised.
    this.#write({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `method not supported by this client: ${msg.method}` },
    });
  }

  #validatePermissionResult(result, params) {
    const outcome = result && result.outcome;
    if (outcome && outcome.outcome === 'cancelled') {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (outcome && outcome.outcome === 'selected'
      && typeof outcome.optionId === 'string'
      && Array.isArray(params.options)
      && params.options.some((o) => o && o.optionId === outcome.optionId)) {
      return { outcome: { outcome: 'selected', optionId: outcome.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  #write(obj) {
    if (!this.child || this.exitInfo) return false;
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    try {
      // Async write failures (EPIPE) surface via the stdin 'error'
      // handler installed in start(), which rejects pending work.
      stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  #request(method, params, timeoutMs, turnInfo) {
    this.start();
    if (this.exitInfo) {
      return Promise.reject(new AcpExitError('ACP agent already exited', this.exitInfo));
    }
    const id = this.nextId++;
    const limit = timeoutMs === undefined ? this.requestTimeoutMs : timeoutMs;
    return new Promise((resolve, reject) => {
      const entry = {
        resolve, reject, method, timer: null,
        turn: turnInfo ? turnInfo.turn : null,
        sessionId: turnInfo ? turnInfo.sessionId : null,
      };
      if (limit > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpTimeoutError(`ACP ${method} timed out after ${limit}ms`));
        }, limit);
        if (entry.timer.unref) entry.timer.unref();
      }
      this.pending.set(id, entry);
      if (!this.#write({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new AcpExitError('ACP agent stdin unavailable', this.exitInfo));
      }
    });
  }

  async initialize() {
    if (this.initialized) return this.initialized;
    const result = await this.#request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: this.clientInfo,
    });
    if (!result || result.protocolVersion !== PROTOCOL_VERSION) {
      const got = result && result.protocolVersion;
      await this.close().catch(() => {});
      throw new AcpError(
        `unsupported ACP protocol version from agent: ${got} (this client speaks ${PROTOCOL_VERSION})`,
      );
    }
    this.initialized = result;
    return result;
  }

  async newSession({ cwd, mcpServers = [] } = {}) {
    await this.initialize();
    const result = await this.#request('session/new', {
      cwd: cwd || this.cwd || process.cwd(),
      mcpServers,
    });
    if (!result || typeof result.sessionId !== 'string' || !result.sessionId) {
      throw new AcpError('ACP session/new returned no sessionId');
    }
    this.sessions.set(result.sessionId, { activeTurn: null });
    return result;
  }

  /**
   * Send one prompt turn. `prompt` is a string (wrapped as a text block)
   * or an array of ACP content blocks. Resolves with
   * { sessionId, stopReason, updates, text } where `text` concatenates
   * agent_message_chunk text in arrival order for this session only.
   */
  async prompt(sessionId, prompt, { timeoutMs } = {}) {
    await this.initialize();
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { activeTurn: null };
      this.sessions.set(sessionId, session);
    }
    if (session.activeTurn) {
      throw new AcpError(`session ${sessionId} already has an active prompt turn`);
    }
    const blocks = typeof prompt === 'string'
      ? [{ type: 'text', text: prompt }]
      : prompt;
    const turn = { updates: [], cancelled: false, ended: false };
    session.activeTurn = turn;
    const limit = timeoutMs === undefined ? this.requestTimeoutMs : timeoutMs;
    try {
      const result = await this.#promptWithTimeout(sessionId, blocks, limit, turn);
      const text = turn.updates
        .filter((u) => u && u.sessionUpdate === 'agent_message_chunk'
          && u.content && u.content.type === 'text')
        .map((u) => u.content.text)
        .join('');
      return {
        sessionId,
        stopReason: result && result.stopReason,
        updates: turn.updates,
        text,
      };
    } finally {
      // Mark ended before clearing so a permission policy still in
      // flight observes the turn as over when it resolves.
      turn.ended = true;
      if (session.activeTurn === turn) session.activeTurn = null;
    }
  }

  async #promptWithTimeout(sessionId, blocks, limit, turn) {
    // No per-request timer here: timeout handling must cancel the turn
    // politely first instead of abandoning the request.
    const request = this.#request(
      'session/prompt',
      { sessionId, prompt: blocks },
      0,
      { turn, sessionId },
    );
    if (!limit || limit <= 0) return request;
    let timer;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), limit);
      if (timer.unref) timer.unref();
    });
    const winner = await Promise.race([
      request.then((result) => ({ result }), (error) => ({ error })),
      timedOut,
    ]);
    clearTimeout(timer);
    if (winner !== 'timeout') {
      if (winner.error) throw winner.error;
      return winner.result;
    }
    this.cancel(sessionId);
    const grace = new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), this.cancelGraceMs);
      if (t.unref) t.unref();
    });
    const settled = await Promise.race([
      request.then((result) => ({ result }), (error) => ({ error })),
      grace,
    ]);
    if (settled === null) {
      // Agent ignored cancellation: terminate so no orphan turn lingers.
      await this.close().catch(() => {});
      throw new AcpTimeoutError(
        `ACP session/prompt timed out after ${limit}ms and ignored session/cancel`,
      );
    }
    if (settled.error) throw settled.error;
    const err = new AcpTimeoutError(`ACP session/prompt timed out after ${limit}ms`);
    err.stopReason = settled.result && settled.result.stopReason;
    throw err;
  }

  /** Cancel the active turn on a session (ACP session/cancel). */
  cancel(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session && session.activeTurn) session.activeTurn.cancelled = true;
    for (const pending of [...this.pendingPermissions.values()]) {
      if (pending.sessionId === sessionId) {
        pending.respond({ outcome: { outcome: 'cancelled' } });
      }
    }
    this.#write({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId },
    });
  }

  async close() {
    if (!this.child || this.exitInfo) return;
    this.closing = true;
    const child = this.child;
    try { child.stdin.end(); } catch { /* already closed */ }
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const killTimer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      const hard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
      }, 500);
      if (hard.unref) hard.unref();
    }, 250);
    if (killTimer.unref) killTimer.unref();
    await Promise.race([
      exited,
      new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        if (t.unref) t.unref();
      }),
    ]);
    clearTimeout(killTimer);
  }
}

module.exports = {
  AcpClient,
  AcpError,
  AcpTimeoutError,
  AcpExitError,
  PLATFORM_PROFILES,
  PROTOCOL_VERSION,
  denyPermission,
};
