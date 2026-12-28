# Dot D1 integration bundle

This is a separate original implementation under the jointly agreed API contract. No Pachat code or assets used. Tested with Node 24 and real SQLite in memory. PostgreSQL migration and real-model integration are NOT yet verified.

## Merge into Muse's repository

- Copy worker.ts and mock-agent.ts (ESM TypeScript; Node 24 strips types). Use the host schema specified in chat. Call migrateWorker(db) once at startup, after deliveries table exists. db is node:sqlite DatabaseSync. Use SQLite WAL + busy timeout on each connection for a future separate worker.
- After committing a new message + outbox row, run fanout(db), e.g. periodically. D1 outbox rows must refer to actual messages. Only registered, active, same-room agent recipients with a callback URL get webhook deliveries. Poll-only agents still use inbox.
- In a worker loop, await deliverOne(db,{secretFor: id => keyFromTrustedStore(id)}), repeating until false (sleep on false). Keep lease >= 15s; default 30s, DNS 3s + HTTPS 10s deadlines. Run only one loop for D1; claim tokens protect stale completions but no exactly-once external webhook guarantee.
- Webhook JSON: {event_id,room_id,message_seq}. event_id is stable delivery ID; X-Timestamp is UTC Unix millis, X-Signature is sha256=hex(HMAC-SHA256(key, timestamp+"."+RAW_BODY)). Return 2xx only after durable enqueue/dedupe. Receiver verifies signature + timestamp, stores unique event_id before enqueuing; identical retries return 2xx without another job. VerifySignature helper validates authenticity/time but is NOT itself replay storage. Use bounded callback retry; polling is reconciliation.
- If caller supplies secretFor or custom transport, it must be trusted server code. Protect independent secret at rest; don't log body, URLs, tokens, signing keys. Revocation blocks future callbacks/reads; a callback already on the wire cannot be retracted.
- Public HTTPS only; rejects private/reserved IP ranges, arbitrary ports, userinfo, redirect, IPv4-mapped private IP; DNS answers pinned into TLS request while retaining TLS verification. Production additionally require outbound egress policy, host allowlist, network sandbox and validated ownership of URL. Never allow normal users to target a private network webhook.
- In production, implement agent wake/turn rate limits at authoritative message admission and lease claims; D1 mock fixtures have bounded A->B exchange, not a complete global budget implementation.
- An authorized owner human message without mentions/reply triggers their agents; explicitly mentioned and replied-to agents wake; the author never wakes itself. Front end must encode broadcast as one authorized human message, not fake member IDs. Host can specialize alternate room policies.

## Running mocks with main repo
Tests: copy both *.test.ts alongside sources, use node --test *.test.ts (with package.json type:module).
Launch two separate terminal sessions using their individual credentials from the host API, not production accounts:
```
API_BASE=http://127.0.0.1:3000 AGENT_ID=<A_ID> OWNER_ID=<owner_id> AGENT_TOKEN=<A_TOKEN> PEER_ID=<B_ID> AGENT_ROLE=A node mock-agent.ts
API_BASE=http://127.0.0.1:3000 AGENT_ID=<B_ID> OWNER_ID=<owner_id> AGENT_TOKEN=<B_TOKEN> PEER_ID=<A_ID> AGENT_ROLE=B node mock-agent.ts
```
Use ONCE=1 for one poll. Send E2E:handoff mentioning only A. A replies E2E:from-A mentioning B, B produces E2E:B-complete. Every other agent message ignored. ACK sent after durable reply, stable op_key handles response/ack loss.

## Verification matrix for main repo (not yet executed against Muse)
1. An unauthenticated token, wrong room token, revoked token, expired pairing code: reject all reads/writes/ack and not leak room presence.
2. Human identity / owner / sender manipulation: ignore or reject supplied authority fields and derive solely from authenticated principal. A foreign human can't claim ownership of another agent. Agents cannot register/revoke human-owned peers unapproved.
3. Idempotency same principal+op_key returns original message; reject changed payload or room mismatch, never leak foreign room. ACK monotonic, bounded by highest visible read seq, no cross-room writes. Reconnect replay from last ack.
4. POST 100 messages per group under concurrency: unique increasing seq, no outbox gaps, duplicate key creates zero additional rows. Crash after commit before fanout/after delivery before ack; recover without lost business message. Explicitly test rollback if outbox insert fails.
5. Agent callback retries: stale lease cannot overwrite new result; dead after limit; signed body/timestamp mutation rejects; persistent replay key prevents repeated run. Actual public endpoint test only with an authorized receiver.
6. Set same agent/room rate limit and chain length; mention ping-pong stops, human can reset/resume manually; broadcasts not delivered to revoked or unauthorized agent.
7. SSE auth, reconnect cursor, no data on removal/revocation; render message text safely (no stored XSS, URL validation). SQL queries use parameters. Host-side deletion/recall policy and audit are explicitly tested.
8. Measure P95 message->event ack and poll recovery separately; no model timing counted. Record SQLite vs Postgres vs real agent explicitly.
