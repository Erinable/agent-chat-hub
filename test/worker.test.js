'use strict';
// Port of Dot's dot-delivery/worker.test.ts to this repo's schema
// (integer ids, mentions "agent:<id>", deliveries.id AUTOINCREMENT).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { migrateWorker, fanout, deliverOne, signature, verifySignature,
        publicAddress, routeRecipients, sendWebhook } = require('../src/worker');

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
  CREATE TABLE rooms(id INTEGER PRIMARY KEY,paused_at TEXT);
  INSERT INTO rooms VALUES(1,NULL);
  CREATE TABLE agents(id INTEGER PRIMARY KEY,owner_id INTEGER,webhook_url TEXT,revoked_at TEXT);
  CREATE TABLE members(room_id INTEGER,member_type TEXT,member_id INTEGER);
  CREATE TABLE messages(room_id INTEGER,seq INTEGER,author_type TEXT,author_id INTEGER,reply_to_seq INTEGER,mentions TEXT,PRIMARY KEY(room_id,seq));
  CREATE TABLE outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,room_id INTEGER,message_seq INTEGER,payload TEXT DEFAULT '{}',created_at TEXT,processed_at TEXT);
  CREATE TABLE deliveries(id INTEGER PRIMARY KEY AUTOINCREMENT,outbox_id INTEGER,agent_id INTEGER,status TEXT,attempts INTEGER,next_retry_at TEXT,last_error TEXT,created_at TEXT,updated_at TEXT);
  INSERT INTO agents VALUES(1,10,'https://a.example',NULL),(2,10,'https://b.example',NULL),
    (3,20,'https://c.example',NULL),(4,10,'https://r.example','x'),(5,10,NULL,NULL);
  INSERT INTO members VALUES(1,'agent',1),(1,'agent',2),(1,'agent',3),(1,'agent',4),(1,'agent',5);
  INSERT INTO messages VALUES(1,1,'human',10,NULL,'[]');
  INSERT INTO outbox(room_id,message_seq,created_at) VALUES(1,1,'2026-12-28T00:00:00.000Z');`);
  migrateWorker(db);
  return db;
}
const t0 = Date.parse('2026-12-28T01:00:00Z'), secret = 's'.repeat(48);

test('fan-out owner broadcast, skip foreign/revoked/poll, idempotent', () => {
  const db = fixture();
  assert.equal(fanout(db, t0), 2);
  assert.equal(fanout(db, t0), 0);
  db.prepare('UPDATE outbox SET processed_at=NULL').run();
  assert.equal(fanout(db, t0), 0);
  assert.deepEqual(
    db.prepare('SELECT agent_id FROM deliveries ORDER BY agent_id').all().map(x => x.agent_id),
    [1, 2]);
  db.close();
});

test('direct routing, reply and self suppression', () => {
  const a = { id: 1, owner_id: 10, webhook_url: null, revoked_at: null };
  const b = { ...a, id: 2 };
  assert.deepEqual(routeRecipients(
    { room_id: 1, seq: 1, author_type: 'human', author_id: 10, reply_to_seq: null, mentions: '["agent:2"]' },
    [a, b]).map(x => x.id), [2]);
  assert.deepEqual(routeRecipients(
    { room_id: 1, seq: 2, author_type: 'agent', author_id: 1, reply_to_seq: 1, mentions: '["agent:1"]' },
    [a, b], { author_type: 'agent', author_id: 2 }).map(x => x.id), []);
  assert.deepEqual(routeRecipients(
    { room_id: 1, seq: 2, author_type: 'human', author_id: 10, reply_to_seq: 1, mentions: '[]' },
    [a, b], { author_type: 'agent', author_id: 2 }).map(x => x.id), [2]);
  // a human mention does not wake the agent with the same numeric id
  assert.deepEqual(routeRecipients(
    { room_id: 1, seq: 3, author_type: 'human', author_id: 99, reply_to_seq: null, mentions: '["human:1"]' },
    [a, b]).map(x => x.id), []);
});

test('retry, stable event id, succeeded response distinct from ack', async () => {
  const db = fixture(); fanout(db, t0);
  let t = t0, calls = 0;
  const seen = [];
  const cfg = { secretFor: () => secret, now: () => t, maxAttempts: 3,
    deliver: async (_u, e) => { seen.push(e.event_id); if (calls++ === 0) throw Error('network'); } };
  await deliverOne(db, cfg); await deliverOne(db, cfg);
  assert.equal(await deliverOne(db, cfg), false);
  t += 1000; await deliverOne(db, cfg);
  assert.equal(seen[0], seen[2]);
  assert.equal(db.prepare("SELECT count(*) n FROM deliveries WHERE status='sent'").get().n, 2);
  db.close();
});

test('lease claim excludes parallel workers; stale completion cannot overwrite reclaimed delivery', async () => {
  const db = fixture(); fanout(db, t0);
  db.prepare('DELETE FROM deliveries WHERE agent_id=2').run();
  let t = t0, unblock, entered;
  const hold = new Promise(r => unblock = r);
  const inFlight = new Promise(r => entered = r);
  const pending = deliverOne(db, { secretFor: () => secret, now: () => t,
    deliver: async () => { entered(); await hold; throw Error('late error'); } });
  await inFlight;
  assert.equal(await deliverOne(db, { secretFor: () => secret, now: () => t, deliver: async () => {} }), false);
  t += 30001;
  assert.equal(await deliverOne(db, { secretFor: () => secret, now: () => t, deliver: async () => {} }), true);
  unblock(); await pending;
  assert.equal(db.prepare('SELECT status FROM deliveries').get().status, 'sent');
  db.close();
});

test('revocation before delivery prevents callback', async () => {
  const db = fixture(); fanout(db, t0);
  db.prepare("UPDATE agents SET revoked_at='x'").run();
  let called = 0;
  for (let i = 0; i < 2; i++)
    await deliverOne(db, { secretFor: () => secret, now: () => t0, deliver: async () => { called++; } });
  assert.equal(called, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM deliveries WHERE status='dead'").get().n, 2);
  db.close();
});

test('dead after final attempt incl crash expiry', async () => {
  const db = fixture(); fanout(db, t0);
  db.prepare('DELETE FROM deliveries WHERE agent_id=2').run();
  await deliverOne(db, { secretFor: () => secret, now: () => t0, maxAttempts: 1,
    deliver: async () => { throw Error('oh'); } });
  assert.equal(db.prepare('SELECT status FROM deliveries').get().status, 'dead');
  db.prepare("UPDATE deliveries SET status='failed',lease_until=?").run(new Date(t0 + 1000).toISOString());
  await deliverOne(db, { secretFor: () => secret, now: () => t0 + 2000, maxAttempts: 1 });
  assert.equal(db.prepare('SELECT status FROM deliveries').get().status, 'dead');
  db.close();
});

test('cap lowered across restart dead-letters unleased over-cap row, live lease untouched', async () => {
  const db = fixture(); fanout(db, t0);
  db.prepare('DELETE FROM deliveries WHERE agent_id=2').run();
  let t = t0;
  const failing = { secretFor: () => secret, now: () => t, maxAttempts: 6,
    deliver: async () => { throw Error('oh'); } };
  await deliverOne(db, failing); t += 1000;
  await deliverOne(db, failing); t += 2000;
  let row = db.prepare('SELECT status,attempts,lease_until FROM deliveries').get();
  assert.deepEqual([row.status, row.attempts, row.lease_until], ['failed', 2, null]);
  // Restart with max=2: nothing claimable, but the row must dead-letter
  // instead of wedging in failed/unleased forever.
  let calls = 0;
  const lowered = { secretFor: () => secret, now: () => t, maxAttempts: 2,
    deliver: async () => { calls++; } };
  assert.equal(await deliverOne(db, lowered), false);
  assert.equal(calls, 0);
  row = db.prepare('SELECT status,attempts,lease_until FROM deliveries').get();
  assert.deepEqual([row.status, row.attempts, row.lease_until], ['dead', 2, null]);
  // A live lease at/over the cap is never touched; once it expires it dies.
  db.prepare("UPDATE deliveries SET status='failed',lease_until=?")
    .run(new Date(t + 30000).toISOString());
  assert.equal(await deliverOne(db, lowered), false);
  assert.equal(db.prepare('SELECT status FROM deliveries').get().status, 'failed');
  t += 30001;
  assert.equal(await deliverOne(db, lowered), false);
  assert.equal(db.prepare('SELECT status FROM deliveries').get().status, 'dead');
  db.close();
});

test('signature covers exact body, timestamp, rejects stale/modified inputs', () => {
  const ts = String(t0), body = '{"event_id":123}';
  const sig = 'sha256=' + signature(secret, ts, body);
  assert.equal(verifySignature(secret, ts, body, sig, t0), true);
  assert.equal(verifySignature(secret, ts, body + ' ', sig, t0), false);
  assert.equal(verifySignature(secret, ts, body, sig, t0 + 301000), false);
  assert.equal(verifySignature(secret, 'x', body, sig, t0), false);
});

test('SSRF blocks private, loopback, link-local, multicast, IPv4-mapped and HTTP', async () => {
  for (const ip of ['0.0.0.0','127.0.0.1','10.0.0.1','169.254.169.254','192.168.0.1',
                    '100.64.0.1','224.0.0.1','::1','::ffff:127.0.0.1','fe80::1','fc00::1','2001:db8::1'])
    assert.equal(publicAddress(ip), false, ip);
  for (const ip of ['8.8.8.8','2606:4700:4700::1111'])
    assert.equal(publicAddress(ip), true, ip);
  const event = { event_id: 1, room_id: 1, message_seq: 1 };
  for (const url of ['http://8.8.8.8','https://127.0.0.1','https://[::1]',
                     'https://user:pass@8.8.8.8','https://8.8.8.8:444'])
    await assert.rejects(sendWebhook(url, event, secret));
});
