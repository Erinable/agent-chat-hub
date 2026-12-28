'use strict';
/**
 * Delivery worker: port of Dot's dot-delivery/worker.ts (reviewed 2026-12-28,
 * no exfiltration / credential reads / shell; network only to the agent's
 * configured webhook_url) adapted to this repo's schema and contract:
 *  - integer ids (deliveries.id is AUTOINCREMENT; event_id = deliveries.id,
 *    stable across retries, receivers dedupe on it)
 *  - mentions are "agent:<id>" / "human:<id>" strings (server-normalized)
 *  - signature unified on Dot's format (see signature() below); the old
 *    in-process stub signed the body only, with no timestamp.
 * Set webhook_secret via secretFor; never reuse the agent bearer token.
 * SQLite transactions are synchronous; network I/O occurs after the lease commits.
 */
const { randomUUID, createHmac, timingSafeEqual } = require('node:crypto');
const { lookup } = require('node:dns/promises');
const { request } = require('node:https');
const { BlockList, isIP } = require('node:net');
const { tx } = require('./db');
const { isAgentRecipient, frozenTargets } = require('./routing');

const iso = (n) => new Date(n).toISOString();

function migrateWorker(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(deliveries)').all().map(x => x.name));
  if (!cols.has('claim_token')) db.exec('ALTER TABLE deliveries ADD COLUMN claim_token TEXT');
  if (!cols.has('lease_until')) db.exec('ALTER TABLE deliveries ADD COLUMN lease_until TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS delivery_agent_unique ON deliveries(outbox_id,agent_id);' +
          'CREATE INDEX IF NOT EXISTS delivery_due ON deliveries(status,next_retry_at,lease_until);');
}

// Shared authoritative policy: mentions > reply target > owner broadcast.
function routeRecipients(message, agents, replyAuthor) {
  return agents.filter(agent => isAgentRecipient(message, agent, replyAuthor));
}

// outbox -> deliveries. Only routed agents WITH a webhook_url get a row;
// poll-only agents wake via /api/inbox + ack, so no fake 'sent' rows for them.
function fanout(db, now = Date.now(), limit = 100) {
  return tx(db, () => {
    const rows = db.prepare(
      'SELECT id,room_id,message_seq,payload FROM outbox WHERE processed_at IS NULL ORDER BY created_at,id LIMIT ?'
    ).all(limit);
    let n = 0;
    const add = db.prepare(
      `INSERT INTO deliveries(outbox_id,agent_id,status,attempts,next_retry_at,created_at,updated_at)
       VALUES(?,?,'pending',0,?,?,?) ON CONFLICT(outbox_id,agent_id) DO NOTHING`);
    for (const row of rows) {
      const m = db.prepare(
        'SELECT room_id,seq,author_type,author_id,reply_to_seq,mentions FROM messages WHERE room_id=? AND seq=?'
      ).get(row.room_id, row.message_seq);
      if (!m) throw Error('outbox references missing message');
      const agents = db.prepare(
        `SELECT a.id,a.owner_id,a.webhook_url,a.revoked_at FROM agents a
         JOIN members m ON m.member_type='agent' AND m.member_id=a.id WHERE m.room_id=?`
      ).all(row.room_id);
      const reply = m.reply_to_seq == null ? undefined : db.prepare(
        'SELECT author_type,author_id FROM messages WHERE room_id=? AND seq=?'
      ).get(row.room_id, m.reply_to_seq);
      const frozen = frozenTargets(row.payload);
      const recipients = frozen === null ? routeRecipients(m, agents, reply) :
        agents.filter(a => !a.revoked_at && frozen.includes(a.id));
      for (const a of recipients.filter(x => x.webhook_url)) {
        const t = iso(now);
        n += Number(add.run(row.id, a.id, t, t, t).changes);
      }
      db.prepare('UPDATE outbox SET processed_at=? WHERE id=?').run(iso(now), row.id);
    }
    return n;
  });
}

function claim(db, now, leaseMs, max) {
  return tx(db, () => {
    const t = iso(now);
    // A delivery at/over the attempt cap dead-letters here when nobody
    // holds a live lease on it. This covers a worker killed on its final
    // attempt (lease expired) and a cap lowered across a restart: a row
    // that failed twice under max=6 is unleased, so with max=2 it could
    // otherwise neither be claimed (attempts<max fails) nor dead-letter.
    // A live lease is never touched — its owner may still finish it.
    db.prepare(
      `UPDATE deliveries SET status='dead',last_error='attempt limit reached',
       claim_token=NULL,lease_until=NULL,updated_at=?
       WHERE status IN ('pending','failed') AND attempts>=?
         AND (lease_until IS NULL OR lease_until<=?)`
    ).run(t, max, t);
    const row = db.prepare(
      `SELECT d.id,d.outbox_id,d.agent_id,d.attempts,o.room_id,o.message_seq,a.webhook_url,a.revoked_at
       FROM deliveries d JOIN outbox o ON o.id=d.outbox_id JOIN agents a ON a.id=d.agent_id
       JOIN rooms r ON r.id=o.room_id
       WHERE r.paused_at IS NULL AND d.status IN ('pending','failed') AND d.attempts<?
         AND (d.next_retry_at IS NULL OR d.next_retry_at<=?)
         AND (d.lease_until IS NULL OR d.lease_until<=?)
       ORDER BY d.next_retry_at,d.created_at,d.id LIMIT 1`
    ).get(max, t, t);
    if (!row) return undefined;
    const c = randomUUID();
    db.prepare('UPDATE deliveries SET attempts=attempts+1,claim_token=?,lease_until=?,updated_at=? WHERE id=?')
      .run(c, iso(now + leaseMs), t, row.id);
    return { ...row, attempts: row.attempts + 1, claim_token: c };
  });
}

function finish(db, d, status, now, error, next) {
  // claim_token guard: a stale worker whose lease was reclaimed cannot
  // overwrite the new owner's result.
  return Number(db.prepare(
    `UPDATE deliveries SET status=?,last_error=?,next_retry_at=?,claim_token=NULL,lease_until=NULL,updated_at=?
     WHERE id=? AND claim_token=?`
  ).run(status, error, iso(next), iso(now), d.id, d.claim_token).changes) === 1;
}

// config: { secretFor(agentId), deliver?(url,event,secret), now?,
//           maxAttempts? (default 6), leaseMs? (default 30000, min 15000),
//           allowPrivateWebhooks? (local dev only: plain fetch transport) }
async function deliverOne(db, c) {
  const now = c.now ?? Date.now, max = c.maxAttempts ?? 6, lease = c.leaseMs ?? 30000;
  if (!Number.isInteger(max) || max < 1 || lease < 15000) throw Error('invalid worker configuration');
  const d = claim(db, now(), lease, max);
  if (!d) return false;
  try {
    // Recheck recipient membership and revocation before actual send.
    const fresh = db.prepare(
      `SELECT a.webhook_url,a.revoked_at FROM agents a
       JOIN members m ON m.member_type='agent' AND m.member_id=a.id
       WHERE a.id=? AND m.room_id=?`
    ).get(d.agent_id, d.room_id);
    if (!fresh || fresh.revoked_at || !fresh.webhook_url) {
      finish(db, d, 'dead', now(), 'recipient unavailable', now());
      return true;
    }
    const secret = await c.secretFor(d.agent_id);
    if (!secret || secret.length < 32) {
      finish(db, d, 'dead', now(), 'webhook signing key missing', now());
      return true;
    }
    // Pause can race with a claimed lease while the secret is being read.
    // Release without burning an attempt if the owner paused before dispatch.
    // A callback already in flight cannot be recalled.
    const paused = db.prepare('SELECT paused_at FROM rooms WHERE id=?').get(d.room_id)?.paused_at;
    if (paused) {
      db.prepare(`UPDATE deliveries SET attempts=attempts-1,claim_token=NULL,lease_until=NULL,updated_at=?
        WHERE id=? AND claim_token=?`).run(iso(now()),d.id,d.claim_token);
      return true;
    }
    const deliver = c.deliver ?? (c.allowPrivateWebhooks ? sendWebhookDev : sendWebhook);
    await deliver(fresh.webhook_url,
      { event_id: d.id, room_id: d.room_id, message_seq: d.message_seq }, secret);
    finish(db, d, 'sent', now(), null, now());
  } catch (e) {
    const t = now(), dead = d.attempts >= max;
    // Fixed generic diagnostic; don't expose callback URLs, secrets or response bodies.
    const category = e instanceof WebhookError ? e.code : 'transport_error';
    const delay = Math.min(3600000, 1000 * 2 ** Math.min(12, d.attempts - 1));
    finish(db, d, dead ? 'dead' : 'failed', t, category, t + delay);
  }
  return true;
}

// Unified signature format (Dot's): X-Timestamp is UTC Unix millis,
// X-Signature is sha256=hex(HMAC-SHA256(secret, timestamp + "." + RAW_BODY)).
// Receivers verify signature + timestamp freshness, then dedupe on event_id
// before enqueueing; verifySignature alone is NOT replay storage.
function signature(secret, timestamp, body) {
  return createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex');
}
function verifySignature(secret, timestamp, body, sig, now = Date.now(), skewMs = 300000) {
  if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > skewMs ||
      !/^sha256=[a-f0-9]{64}$/.test(sig)) return false;
  return timingSafeEqual(Buffer.from(sig.slice(7), 'hex'),
                         Buffer.from(signature(secret, timestamp, body), 'hex'));
}

const denied = new BlockList();
for (const [ip, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],
  ['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],
  ['224.0.0.0',4],['240.0.0.0',4]]) denied.addSubnet(ip, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [ip, prefix] of [['2001::',23],['2001:db8::',32],['2002::',16]])
  denied.addSubnet(ip, prefix, 'ipv6');
function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !denied.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !denied.check(address, 'ipv6');
  return false;
}

class WebhookError extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function resolvePublicDns(hostname) {
  let timer;
  try {
    return await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new WebhookError('dns_timeout')), 3000); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

// Production transport: public HTTPS only (port 443), no userinfo/hash/redirect,
// every DNS answer must be public and the chosen address is pinned into the
// TLS request (no second lookup -> no DNS rebinding), TLS verification kept.
async function sendWebhook(url, event, secret) {
  let u;
  try { u = new URL(url); } catch { throw new WebhookError('bad_url'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash ||
      (u.port && u.port !== '443')) throw new WebhookError('https_only');
  const hostname = u.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await resolvePublicDns(hostname);
  if (!addresses.length || addresses.some(a => !publicAddress(a.address)))
    throw new WebhookError('blocked_address');
  const pinned = addresses[0];
  const body = JSON.stringify(event), ts = String(Date.now());
  await new Promise((resolve, reject) => {
    const req = request(u, {
      method: 'POST', family: pinned.family, autoSelectFamily: false, agent: false,
      lookup: (_host, _options, cb) => cb(null, pinned.address, pinned.family),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'X-Timestamp': ts,
        'X-Signature': 'sha256=' + signature(secret, ts, body),
      },
    }, res => {
      const ok = res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300;
      res.destroy();
      if (ok) resolve(); else reject(new WebhookError('http_non_2xx'));
    });
    const deadline = setTimeout(() => req.destroy(new WebhookError('timeout')), 10000);
    req.once('close', () => clearTimeout(deadline));
    req.on('error', reject);
    req.end(body);
  });
}

// Local-dev transport, ONLY when ALLOW_PRIVATE_WEBHOOKS=1: allows http/private
// targets (e.g. a receiver on 127.0.0.1) but keeps the same signed format and
// refuses redirects. Never enable outside local dev/tests.
async function sendWebhookDev(url, event, secret) {
  const body = JSON.stringify(event), ts = String(Date.now());
  const res = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: {
      'content-type': 'application/json',
      'x-timestamp': ts,
      'x-signature': 'sha256=' + signature(secret, ts, body),
    },
    body,
  });
  if (!res.ok) throw new WebhookError('http_non_2xx');
}

module.exports = {
  migrateWorker, routeRecipients, fanout, deliverOne,
  signature, verifySignature, publicAddress, sendWebhook, sendWebhookDev, WebhookError,
};
