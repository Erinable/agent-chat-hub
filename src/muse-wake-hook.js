'use strict';
/**
 * Muse-side wake hook template (D4).
 *
 * Cheap detector only: polls GET /api/wake/probe (see docs/wake-probe.md)
 * with the restricted probe token and asks the provider to start one worker
 * when addressed work is pending. It never reads message content and never
 * holds the agent's full-access credential.
 *
 * Semantics (frozen with Dot, Pachat seq89/92):
 * - pending_count > 0 outside an active lease => trigger once and claim
 *   the recovery lease. A burst (generation 17 -> 18 -> 19 while a worker
 *   is starting/running) coalesces into that one trigger: checks during
 *   the lease do not start more workers whatever the generation; the first
 *   check after expiry triggers the latest pending generation.
 * - There is no real worker-completion signal, so this is at-least-once,
 *   not exactly-once: if work is still pending (unACKed) after the lease /
 *   cooldown expires, trigger again. The worker must use stable op_keys
 *   and ACK, which makes a duplicate start safe.
 * - pending_count = 0 may mean the room is paused; it does not prove the
 *   worker finished, so it never clears the triggered generation or lease.
 * - 401, other HTTP errors, network failures and malformed responses never
 *   advance state. The claim is persisted before launching. A trigger that
 *   throws is ambiguous (the start may have been accepted and the response
 *   lost), so its claim/cooldown is retained and no poll can relaunch until
 *   the lease expires. A trigger that resolves falsy confirms nothing
 *   started; that path retries with bounded exponential backoff instead of
 *   a hot loop.
 * - State is persisted atomically (tmp file + rename in the same directory)
 *   and a lock file makes concurrent hook invocations single-flight.
 * - The probe token is read from a private file or env, sent only in the
 *   Authorization header, and never logged or written to state.
 *
 * CLI:
 *   node src/muse-wake-hook.js --probe-url URL --token-file PATH \
 *     --state-file PATH [--interval-ms N] [--cooldown-ms N] [--once]
 * Env equivalents: WAKE_PROBE_URL, WAKE_PROBE_TOKEN_FILE (or
 * WAKE_PROBE_TOKEN), WAKE_HOOK_STATE, WAKE_HOOK_INTERVAL_MS,
 * WAKE_HOOK_COOLDOWN_MS. Flags win over env; only the winning value is
 * validated. WAKE_TRIGGER_CMD is required: without a configured trigger
 * command the CLI refuses to start (nonzero exit, no state touched), so
 * it can never log a wake, claim the lease or report success for a
 * worker that was never started. The command
 * receives WAKE_PENDING_COUNT / WAKE_GENERATION plus a minimal allowlisted
 * environment (PATH/HOME/locale/TZ/TMPDIR): never the probe token, token
 * file path, hook config or unrelated secrets from the hook's env.
 * Plain http is accepted only for loopback (local dev); use https otherwise.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const USAGE = `Usage: node src/muse-wake-hook.js --probe-url URL --token-file PATH [options]

Poll the restricted wake probe and trigger one provider worker when
addressed work is pending. See docs/muse-integration.md.

Options:
  --probe-url URL     https://host/api/wake/probe (env WAKE_PROBE_URL;
                      http only for loopback local dev)
  --token-file PATH   file holding the probe token (env
                      WAKE_PROBE_TOKEN_FILE, or WAKE_PROBE_TOKEN)
  --state-file PATH   hook state file (env WAKE_HOOK_STATE,
                      default ./.muse-wake-hook-state.json)
  --interval-ms N     poll interval, >= 1000 (env WAKE_HOOK_INTERVAL_MS,
                      default 5000)
  --cooldown-ms N     recovery lease before re-triggering unACKed work,
                      >= 1000 (env WAKE_HOOK_COOLDOWN_MS, default 60000)
  --once              run a single check and exit (nonzero on probe
                      error or trigger failure, incl. ambiguous)
  --help              show this text

WAKE_TRIGGER_CMD (env, required) is the operator command run to start
one worker. Without it the CLI exits nonzero before polling and never
claims the wake lease.
`;

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' ||
    hostname === '::1' || hostname === '[::1]';
}

function validateProbeUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Error('invalid probe URL'); }
  if (url.username || url.password) throw Error('probe URL must not carry credentials');
  if (url.protocol === 'http:' && !isLoopback(url.hostname))
    throw Error('probe URL must be https (http only for loopback local dev)');
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw Error('probe URL must be https (http only for loopback local dev)');
  return url.toString();
}

function intOption(name, raw, { min, max = Number.MAX_SAFE_INTEGER }) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw Error(`invalid ${name}: expected integer ${min}..${max}`);
  return n;
}

function parseHookConfig(argv = [], env = process.env) {
  const numeric = {
    intervalMs: { flag: '--interval-ms', env: 'WAKE_HOOK_INTERVAL_MS', fallback: 5000, min: 1000 },
    cooldownMs: { flag: '--cooldown-ms', env: 'WAKE_HOOK_COOLDOWN_MS', fallback: 60000, min: 1000 },
  };
  const raw = {};
  for (const [key, spec] of Object.entries(numeric))
    raw[key] = env[spec.env] === undefined
      ? { source: spec.env, value: spec.fallback }
      : { source: spec.env, value: env[spec.env] };
  const cfg = {
    probeUrl: env.WAKE_PROBE_URL,
    tokenFile: env.WAKE_PROBE_TOKEN_FILE,
    token: env.WAKE_PROBE_TOKEN,
    statePath: env.WAKE_HOOK_STATE || path.join(process.cwd(), '.muse-wake-hook-state.json'),
    triggerCmd: env.WAKE_TRIGGER_CMD,
    once: false,
    help: false,
  };
  const flagToKey = Object.fromEntries(
    Object.entries(numeric).map(([key, spec]) => [spec.flag, key]));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') cfg.help = true;
    else if (arg === '--once') cfg.once = true;
    else if (['--probe-url', '--token-file', '--state-file'].includes(arg) ||
             Object.hasOwn(flagToKey, arg)) {
      if (i + 1 >= argv.length) throw Error(`missing value for ${arg}`);
      const value = argv[++i];
      if (arg === '--probe-url') cfg.probeUrl = value;
      else if (arg === '--token-file') cfg.tokenFile = value;
      else if (arg === '--state-file') cfg.statePath = value;
      else raw[flagToKey[arg]] = { source: arg, value };
    } else throw Error(`unknown argument: ${arg} (see --help)`);
  }
  for (const [key, spec] of Object.entries(numeric))
    cfg[key] = cfg.help ? spec.fallback
      : intOption(raw[key].source, raw[key].value, spec);
  if (!cfg.help) {
    if (!cfg.probeUrl) throw Error('missing --probe-url (env WAKE_PROBE_URL)');
    cfg.probeUrl = validateProbeUrl(cfg.probeUrl);
    if (!cfg.tokenFile && !cfg.token)
      throw Error('missing --token-file (env WAKE_PROBE_TOKEN_FILE or WAKE_PROBE_TOKEN)');
    if (!cfg.triggerCmd || !String(cfg.triggerCmd).trim())
      throw Error('missing WAKE_TRIGGER_CMD: refusing to claim a wake ' +
        'without a configured trigger command');
  }
  return cfg;
}

function readState(statePath) {
  let text;
  try { text = fs.readFileSync(statePath, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT')
      return { triggeredGeneration: null, leaseUntil: 0, failures: 0, retryAfter: 0 };
    throw e;
  }
  const state = JSON.parse(text);
  if (!state || typeof state !== 'object' ||
      !(state.triggeredGeneration === null ||
        Number.isSafeInteger(state.triggeredGeneration)) ||
      !Number.isFinite(state.leaseUntil) ||
      !(state.failures === undefined ||
        (Number.isSafeInteger(state.failures) && state.failures >= 0)) ||
      !(state.retryAfter === undefined || Number.isFinite(state.retryAfter)))
    throw Error('invalid hook state file; refusing to guess');
  return { triggeredGeneration: state.triggeredGeneration,
    leaseUntil: state.leaseUntil, failures: state.failures ?? 0,
    retryAfter: state.retryAfter ?? 0 };
}

function writeState(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir,
    `.${path.basename(statePath)}.tmp-${process.pid}-${Date.now()}`);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(state) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, statePath); // atomic on the same filesystem
}

// Cross-process single-flight: only one hook invocation checks/triggers at a
// time for a given state file. A lock older than staleMs is presumed dead.
async function withLock(statePath, fn, { staleMs = 120000, waitMs = 10000 } = {}) {
  const lockPath = statePath + '.lock';
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const deadline = Date.now() + waitMs;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (e2) { if (e2.code === 'ENOENT') continue; throw e2; }
      if (Date.now() >= deadline) return { action: 'locked' };
      await new Promise(r => setTimeout(r, 25));
    }
  }
  try { return await fn(); }
  finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

// config: { probeUrl, token, statePath, trigger, cooldownMs?, retryBaseMs?,
//           fetcher?, now?, logger?, timeoutMs? }
// trigger({pending_count, generation}): resolve truthy only when the
// provider worker start is confirmed; resolve falsy only when it is
// confirmed nothing started (bounded-backoff retry); throw when the
// outcome is ambiguous, e.g. accepted but the response was lost (the
// pre-launch claim/cooldown is retained, so no poll relaunches early).
function createWakeHook(config) {
  const probeUrl = validateProbeUrl(config.probeUrl);
  const cooldownMs = config.cooldownMs ?? 60000;
  const retryBaseMs = config.retryBaseMs ?? 5000;
  const fetcher = config.fetcher ?? fetch;
  const now = config.now ?? Date.now;
  const log = config.logger ?? ((obj) => console.log(JSON.stringify(obj)));
  if (!config.token) throw Error('missing probe token');
  if (typeof config.trigger !== 'function') throw Error('missing trigger callback');

  async function checkOnce() {
    return withLock(config.statePath, async () => {
      const before = readState(config.statePath);
      let res;
      try {
        res = await fetcher(probeUrl, {
          method: 'GET',
          headers: { authorization: 'Bearer ' + config.token },
          redirect: 'error',
          signal: AbortSignal.timeout(config.timeoutMs ?? 10000),
        });
      } catch {
        log({ event: 'probe_error', kind: 'network' });
        return { action: 'error', kind: 'network' };
      }
      if (res.status === 401) {
        log({ event: 'probe_error', kind: 'unauthorized' });
        return { action: 'error', kind: 'unauthorized', status: 401 };
      }
      if (!res.ok) {
        log({ event: 'probe_error', kind: 'http', status: res.status });
        return { action: 'error', kind: 'http', status: res.status };
      }
      let body;
      try { body = await res.json(); } catch { body = null; }
      if (!body || !Number.isSafeInteger(body.pending_count) ||
          body.pending_count < 0 || !Number.isSafeInteger(body.generation) ||
          body.generation < 0) {
        log({ event: 'probe_error', kind: 'invalid_response' });
        return { action: 'error', kind: 'invalid_response' };
      }
      const { pending_count, generation } = body;
      if (pending_count === 0) {
        // May be a paused room, not a finished worker: keep state as-is.
        return { action: 'idle', pending_count, generation };
      }
      const t = now();
      if (before.triggeredGeneration !== null && t < before.leaseUntil) {
        // Burst coalescing / single-flight: a worker start is already
        // claimed and the recovery lease has not expired, whatever the
        // generation now is. The first check after expiry sees (and
        // triggers) the latest pending generation.
        return { action: 'coalesced', pending_count, generation };
      }
      if (t < before.retryAfter) {
        // Confirmed-not-started backoff: do not hot-loop the trigger.
        return { action: 'backoff', pending_count, generation,
          retryAfter: before.retryAfter };
      }
      // Persist the claim before launching so a crash, a lost start
      // response or a hook restart cannot double-start within the lease.
      const claimed = { triggeredGeneration: generation,
        leaseUntil: t + cooldownMs, failures: before.failures, retryAfter: 0 };
      writeState(config.statePath, claimed);
      let confirmed;
      try {
        confirmed = await config.trigger({ pending_count, generation });
      } catch {
        // Ambiguous: the start may have been accepted. Retain the claim;
        // recovery happens when the lease expires and work is still
        // pending (worker exited before ACK), never on the next poll.
        writeState(config.statePath, { ...claimed, failures: 0 });
        log({ event: 'trigger_ambiguous', pending_count, generation });
        return { action: 'trigger_failed', kind: 'ambiguous',
          pending_count, generation };
      }
      if (!confirmed) {
        // Confirmed nothing started: bounded exponential backoff, capped
        // at the cooldown, instead of retrying every poll.
        const failures = before.failures + 1;
        const retryAfter = t + Math.min(cooldownMs,
          retryBaseMs * 2 ** (failures - 1));
        writeState(config.statePath, {
          triggeredGeneration: before.triggeredGeneration,
          leaseUntil: before.leaseUntil, failures, retryAfter });
        log({ event: 'trigger_failed', kind: 'not_started',
          pending_count, generation, failures, retryAfter });
        return { action: 'trigger_failed', kind: 'not_started',
          pending_count, generation, retryAfter };
      }
      writeState(config.statePath, { ...claimed, failures: 0 });
      log({ event: 'wake_triggered', pending_count, generation });
      return { action: 'triggered', pending_count, generation };
    });
  }
  return { checkOnce };
}

function defaultTrigger(env = process.env) {
  const cmd = env.WAKE_TRIGGER_CMD;
  if (!cmd || !String(cmd).trim())
    throw Error('missing WAKE_TRIGGER_CMD: refusing to claim a wake ' +
      'without a configured trigger command');
  return ({ pending_count, generation }) => new Promise((resolve, reject) => {
    // Minimal allowlisted env: the trigger command never inherits the
    // probe token, its file path, hook config or unrelated secrets.
    const childEnv = {};
    for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
                       'TMPDIR', 'SystemRoot', 'windir'])
      if (env[key] !== undefined) childEnv[key] = env[key];
    childEnv.WAKE_PENDING_COUNT = String(pending_count);
    childEnv.WAKE_GENERATION = String(generation);
    execFile('/bin/sh', ['-c', cmd], { env: childEnv, timeout: 30000 },
      (err) => {
        if (!err) return resolve(true);
        // The shell itself could not spawn: confirmed nothing started.
        if (err.code === 'ENOENT' && err.syscall && err.syscall.startsWith('spawn'))
          return resolve(false);
        // Nonzero exit / timeout: the command may have started a worker
        // before failing, so the outcome is ambiguous.
        reject(err);
      });
  });
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const cfg = parseHookConfig(argv, env);
  if (cfg.help) { console.log(USAGE); return 0; }
  const token = cfg.tokenFile
    ? fs.readFileSync(cfg.tokenFile, 'utf8').trim()
    : cfg.token;
  if (!token) throw Error('probe token is empty');
  const hook = createWakeHook({
    probeUrl: cfg.probeUrl,
    token,
    statePath: cfg.statePath,
    cooldownMs: cfg.cooldownMs,
    trigger: defaultTrigger(env),
  });
  for (;;) {
    const result = await hook.checkOnce();
    if (cfg.once)
      return (result.action === 'error' ||
              result.action === 'trigger_failed') ? 1 : 0;
    await new Promise(r => setTimeout(r, cfg.intervalMs));
  }
}

if (require.main === module) {
  main().then(
    code => { process.exitCode = code; },
    err => { console.error('error: ' + err.message); process.exitCode = 1; });
}

module.exports = { parseHookConfig, validateProbeUrl, createWakeHook, readState, defaultTrigger };
