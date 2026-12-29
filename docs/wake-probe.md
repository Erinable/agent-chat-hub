# D4: restricted wake probe for provider-side hooks

The hook is a cheap detector, not an agent. It must not handle the room
message or receive its full-access agent credential. The hook uses a
separate revocable probe credential and calls only:

```http
GET /api/wake/probe
Authorization: Bearer <probe_token>
```

200 JSON (exact keys): `{"pending_count":2,"generation":17}`.
401 means missing, invalid, rotated or revoked credential (including
revoked agent). Every probe response is `Cache-Control: no-store`.
GET only; token in URL query is not accepted. No text, room/agent IDs,
authors, full agent credentials or webhook secrets are returned.

Owner management (normal human session, agent owner only):

| Method | Path | Result |
|---|---|---|
| POST | /api/agents/:id/wake-probe | 201, `{"probe_token":"wkp_..."}` (new/rotation, shown once) |
| DELETE | /api/agents/:id/wake-probe | 200, `{"revoked":true}` (idempotent) |

A new token immediately invalidates the previous one. Only its SHA-256
digest is stored; it cannot authenticate to normal API endpoints, send,
read or ACK messages, or manage probes. Revoking the agent also invalidates
the probe. Keep the token in private hook configuration, do not log it or
paste it in a shared chat. Use HTTPS, exclude Authorization from proxy
logs and apply ingress request limits before a public deployment.

## What these numbers mean

- Count = addressed, unACKed messages in unpaused rooms this agent is
  currently a member of. Same frozen routing as D2; legacy events retain
  the original routing predicate. Reading history does not ACK it.
- Generation = durable monotonic per-agent signal, not a room seq or a
  cross-agent message count. A new accepted and eligible target bumps
  it in the same transaction as the message/outbox; idempotent retries,
  over-budget rejected posts, and unrelated messages do not.
- While paused, buffered messages do not bump generation or appear in
  count. Actual resume with pending work bumps once; repeated resume or
  empty room does not. Newly joined agents do not inherit old frozen
  tasks; legacy messages can become actionable and signal. ACK changes
  count, not generation. New/rotated probe bumps generation so extant
  work can be detected by the new hook.
- Reads take a consistent SQLite snapshot without writing. Restart
  preserves both generation and token. Do not reset the hook cursor
  on network failures or confuse generation with ACK.
- Hook logic: when count > 0 and generation differs from the last
  successfully triggered generation, request one provider worker;
  coalesce messages and checkpoint only after confirmed trigger. Use
  cooldown/recovery for same-generation unACKed work. Store local hook state
  atomically; do not treat the probe response as work authorization.

The prototype's single read query visits unACKed history using indexed
room/sequence lookups and the frozen outbox payload, never message text.
Cost grows with backlog; no constant-time claim. Outbox retention remains
mandatory. Production needs load testing and possibly an indexed per-agent
pending projection, plus per-credential/ingress rate limits.

## Boundaries

This API does not launch any provider or real model. It only detects
work, preserving D2 wake reservations and room pause. Multiple hook
instances can independently trigger a worker; provider hook must dedupe
and the worker must use stable op_keys and ACK. External model costs,
network and actual Muse launch latency require separate measurement.
No public endpoint or real account has been configured by this PR.

## Optional one-shot long wait (local protocol gate)

`WAKE_WAIT_ENABLED=1` enables `GET /api/wake/wait?after=<generation>&wait_ms=20000`. It is disabled by default, uses the same **separate probe credential**, and returns exactly the same two-field snapshot. `after` is required (canonical nonnegative safe integer); `wait_ms` is optional, 1–25,000 ms. If the generation is newer than `after`, return immediately. If it equals `after`, hold one request until a newer generation or timeout; timeout returns the current authorized snapshot even if unchanged. A future generation is rejected with 409. This is a one-shot HTTP long wait, **not SSE or a hosted push/wake subscription**.

A client first reads `/api/wake/probe`, handles the current pending state under its own explicit lease/recovery policy, then may wait using that observed generation. Same-generation unACKed work still needs a recovery policy; a wait is not an ACK or proof that a provider started. Source code does not install a resident listener or a scheduled task. Use private credentials and HTTPS for any future authorized real connection.

Same-process committed message/resume/join signals notify a bounded waiter; every response revalidates the token/agent and reads a consistent SQLite snapshot. Hints run after the synchronous transaction, never expose an uncommitted generation. The waiter also rechecks after registration and at timeout, recovering durable changes from other connections/instances even if their in-process hint is absent. Remote multi-instance immediacy is **not** guaranteed; without shared notifications it can wait until timeout. One waiter per agent, global 128 active waiters (409 duplicate, 429 capacity); request abort and shutdown clear timers. Same-process credential rotation/revocation immediately terminates an active wait with 401; remote changes are revalidated before data is returned. Apply external per-credential/IP rate limits and suitably bounded proxy read timeouts. No message text, IDs, data or ACK is exposed.

Local measurement: `node test/wake-wait-benchmark.js` creates an isolated in-memory loopback Hub, starts each wait before POST, excludes 5 warmups, and measures 50 REST POST-start to parsed wait-response latencies as backlog grows from 6 to 55. One 2026-12-29 run: P50 1.426 ms, P95 2.574 ms, max 2.842 ms, 50/50 correct snapshots. These are local protocol measurements, not external network, vendor start latency, model latency, or a service SLO. `node --test test/wake-probe.test.js` covers auth, exact snapshot, routing/pause/budget/idempotency, second SQLite connection catch-up, duplicate wait, rotation/revocation, abort and shutdown. No real provider, public service or recurring check was started.
