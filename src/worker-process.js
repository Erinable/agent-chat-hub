'use strict';
/**
 * Standalone delivery worker process (D2).
 *
 * This is only a process/CLI shell around the existing worker contract in
 * src/worker.js: `fanout(db, now, limit)` stages deliveries from the outbox
 * and `deliverOne(db, config)` claims + sends one delivery under lease.
 * Neither interface changes here, so the in-process tick in src/server.js
 * and this external process can run against the same SQLite file — the
 * claim_token/lease_until columns arbitrate between them.
 *
 * Outbox rows are append-only: this process never deletes or rewrites them
 * (fanout only stamps processed_at). Frozen routing targets and daily wake
 * accounting are derived from those rows, so they must be retained while
 * their messages exist. See docs/deployment.md.
 *
 * CLI:
 *   node src/worker-process.js [--db PATH] [--interval-ms N] [--once]
 *                              [--max-attempts N] [--lease-ms N]
 *                              [--batch N] [--allow-private-webhooks]
 * Env equivalents: DB_PATH, WORKER_INTERVAL_MS, WORKER_MAX_ATTEMPTS,
 * WORKER_LEASE_MS, WORKER_BATCH, ALLOW_PRIVATE_WEBHOOKS=1 (local dev only).
 * Flags win over env. Logs are one JSON object per line with counts only —
 * never webhook URLs, secrets or message text.
 */
const path = require('node:path');
const { openDb } = require('./db');
const { migrateWorker, fanout, deliverOne } = require('./worker');

const USAGE = `Usage: node src/worker-process.js [options]

Standalone webhook delivery worker. Shares the SQLite DB file with the API
server (DB_PATH); run the server with WORKER_MODE=external to disable its
in-process worker tick, or leave both running — leases arbitrate.

Options:
  --db PATH                 SQLite file (env DB_PATH, default ./data.db)
  --interval-ms N           tick interval, >= 50 (env WORKER_INTERVAL_MS, default 500)
  --once                    run a single tick and exit (cron / smoke test)
  --max-attempts N          delivery attempts before dead (env WORKER_MAX_ATTEMPTS, default 6)
  --lease-ms N              claim lease, >= 15000 (env WORKER_LEASE_MS, default 30000)
  --batch N                 max deliveries processed per tick (env WORKER_BATCH, default 100)
  --allow-private-webhooks  local dev only: plain fetch transport to private
                            addresses (env ALLOW_PRIVATE_WEBHOOKS=1). Never in production.
  --help                    show this text
`;

function intOption(name, raw, { min, max = Number.MAX_SAFE_INTEGER }) {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw Error(`invalid ${name}: expected integer ${min}..${max}`);
  return n;
}

function parseWorkerConfig(argv = [], env = process.env) {
  // Flags win over env, so only the winning value is validated: an invalid
  // env value that a flag overrides must not reject the command (and vice
  // versa a flag's own invalid value still fails, naming the flag).
  const numeric = {
    intervalMs: { flag: '--interval-ms', env: 'WORKER_INTERVAL_MS', fallback: 500, min: 50 },
    maxAttempts: { flag: '--max-attempts', env: 'WORKER_MAX_ATTEMPTS', fallback: 6, min: 1, max: 100 },
    leaseMs: { flag: '--lease-ms', env: 'WORKER_LEASE_MS', fallback: 30000, min: 15000 },
    batch: { flag: '--batch', env: 'WORKER_BATCH', fallback: 100, min: 1, max: 10000 },
  };
  const raw = {}; // key -> { source, value } before validation
  for (const [key, spec] of Object.entries(numeric))
    raw[key] = env[spec.env] === undefined
      ? { source: spec.env, value: spec.fallback }
      : { source: spec.env, value: env[spec.env] };
  const cfg = {
    dbPath: env.DB_PATH || path.join(__dirname, '..', 'data.db'),
    once: false,
    allowPrivateWebhooks: env.ALLOW_PRIVATE_WEBHOOKS === '1',
    help: false,
  };
  const flagToKey = Object.fromEntries(
    Object.entries(numeric).map(([key, spec]) => [spec.flag, key]));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') cfg.help = true;
    else if (arg === '--once') cfg.once = true;
    else if (arg === '--allow-private-webhooks') cfg.allowPrivateWebhooks = true;
    else if (arg === '--db' || Object.hasOwn(flagToKey, arg)) {
      if (i + 1 >= argv.length) throw Error(`missing value for ${arg}`);
      const value = argv[++i];
      if (arg === '--db') cfg.dbPath = value;
      else raw[flagToKey[arg]] = { source: arg, value };
    } else throw Error(`unknown argument: ${arg} (see --help)`);
  }
  for (const [key, spec] of Object.entries(numeric))
    cfg[key] = cfg.help ? spec.fallback
      : intOption(raw[key].source, raw[key].value, spec);
  if (!cfg.help && (!cfg.dbPath || cfg.dbPath === ':memory:'))
    throw Error('worker needs a real DB file path (--db / DB_PATH); :memory: cannot be shared with the server');
  return cfg;
}

// Server-side switch: WORKER_MODE=external disables the in-process tick so
// this standalone process is the only delivery worker. Default keeps the
// historical in-process behaviour. Returns the tick interval (0 = off).
function resolveServerWorkerIntervalMs(env = process.env) {
  const mode = env.WORKER_MODE ?? 'in-process';
  if (mode !== 'in-process' && mode !== 'external')
    throw Error(`invalid WORKER_MODE: expected in-process or external`);
  if (mode === 'external') return 0;
  return env.WORKER_INTERVAL_MS === undefined ? 500
    : intOption('WORKER_INTERVAL_MS', env.WORKER_INTERVAL_MS, { min: 50 });
}

// config: { db, secretFor(agentId), deliver?, allowPrivateWebhooks?,
//           intervalMs?, maxAttempts?, leaseMs?, batch?, logger? }
// `deliver` is a test seam passed through to deliverOne; production uses
// the SSRF-guarded transport in src/worker.js.
function createWorkerRunner(config) {
  const { db } = config;
  const intervalMs = config.intervalMs ?? 500;
  const batch = config.batch ?? 100;
  const log = config.logger ?? ((obj) => console.log(JSON.stringify(obj)));
  let timer = null;
  let inFlight = null;
  let stopping = false;

  async function runOnce() {
    if (inFlight || stopping) return { skipped: true, fannedOut: 0, processed: 0 };
    inFlight = (async () => {
      const fannedOut = fanout(db);
      let processed = 0;
      // Check stopping before every new claim: once stop() is requested the
      // delivery already in flight finishes, but no further delivery is
      // claimed — the rest stay queued for the next start. Without this a
      // SIGTERM mid-batch would keep sending up to `batch` callbacks and
      // blow the process manager's stop timeout.
      while (!stopping && processed < batch && await deliverOne(db, {
        secretFor: config.secretFor,
        deliver: config.deliver,
        allowPrivateWebhooks: config.allowPrivateWebhooks === true,
        maxAttempts: config.maxAttempts,
        leaseMs: config.leaseMs,
      })) processed++;
      return { skipped: false, fannedOut, processed };
    })();
    try { return await inFlight; } finally { inFlight = null; }
  }

  function start() {
    if (timer) return;
    stopping = false;
    const tick = () => runOnce()
      .then((r) => { if (r.fannedOut || r.processed) log({ event: 'tick', ...r }); })
      .catch(() => log({ event: 'tick_error' }));
    timer = setInterval(tick, intervalMs);
    tick();
  }

  // Set stopping first (synchronously, before any await) so the batch loop
  // claims nothing new, stop scheduling, then wait for a tick already in
  // flight so the one claimed delivery finishes (or fails and backs off)
  // instead of being abandoned mid-send. Anything still leased after a
  // hard kill is reclaimed when the lease expires.
  async function stop() {
    stopping = true;
    if (timer) { clearInterval(timer); timer = null; }
    if (inFlight) { try { await inFlight; } catch { /* logged by tick */ } }
  }

  return { runOnce, start, stop };
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const cfg = parseWorkerConfig(argv, env);
  if (cfg.help) { process.stdout.write(USAGE); return 0; }
  const db = openDb(cfg.dbPath);
  try {
    migrateWorker(db);
    const runner = createWorkerRunner({
      db,
      intervalMs: cfg.intervalMs,
      batch: cfg.batch,
      maxAttempts: cfg.maxAttempts,
      leaseMs: cfg.leaseMs,
      allowPrivateWebhooks: cfg.allowPrivateWebhooks,
      // Signing secret lives in the agents row (prototype-grade raw storage,
      // see README). It is read per delivery and never logged.
      secretFor: (agentId) => {
        const a = db.prepare('SELECT webhook_secret FROM agents WHERE id=?').get(agentId);
        return a ? a.webhook_secret : null;
      },
    });
    if (cfg.once) {
      const r = await runner.runOnce();
      console.log(JSON.stringify({ event: 'tick', ...r }));
      return 0;
    }
    // Register signal handlers before logging worker_started / starting
    // ticks, so a SIGTERM that races startup still shuts down cleanly
    // instead of killing the process by default disposition. stop() sets
    // the stopping flag synchronously in the handler, so no new delivery
    // can be claimed after SIGTERM/SIGINT even if the in-flight callback
    // completes in the same tick.
    let shutdownSeen = false;
    const shutdownRequested = new Promise((resolve) => {
      const shutdown = () => { shutdownSeen = true; void runner.stop(); resolve(); };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
    });
    console.log(JSON.stringify({
      event: 'worker_started', interval_ms: cfg.intervalMs, batch: cfg.batch,
      max_attempts: cfg.maxAttempts, lease_ms: cfg.leaseMs,
      allow_private_webhooks: cfg.allowPrivateWebhooks,
    }));
    if (!shutdownSeen) runner.start();
    await shutdownRequested;
    await runner.stop();
    console.log(JSON.stringify({ event: 'worker_stopped' }));
    return 0;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(JSON.stringify({ event: 'worker_error', error: String(e && e.message || e).slice(0, 200) }));
      process.exitCode = 1;
    },
  );
}

module.exports = { parseWorkerConfig, resolveServerWorkerIntervalMs, createWorkerRunner, USAGE };
