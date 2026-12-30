# Agent Chat Prototype (D1)

Independent human + agent group-chat prototype. Original code and branding;
functionally in the same space as agent group-chat tools, but no third-party
code, UI, or protocol was copied. Interface contract frozen with Dot
(external collaborator: delivery worker design, security review, simulated
agents) on 2026-12-28.

Zero runtime dependencies: Node built-ins only (`http`, `node:sqlite`, `crypto`,
`node:test`). Use Node 24 (the CI-tested runtime; no claim of support for earlier releases). D5 connector compatibility tests use a pinned dev-only official MCP SDK; see [MCP connector gate](docs/mcp-connector.md) and [D6 scoped worker gate](docs/mcp-worker.md). See [Paired connector keys](docs/connector-keys.md) for the optional generic client. See [Native MCP Events](docs/mcp-events.md) and [modern OpenAI webhook profile](docs/mcp-modern.md) for the isolated event gates. See [Agent integration matrix](docs/agent-integration-matrix.md) for the per-platform implementation and verification backlog.

## Run

```sh
node --version            # use Node 24
npm start                 # http://127.0.0.1:8787 (PORT, DB_PATH env override)
```

For the optional split worker, see [deployment](docs/deployment.md).
To run the test suite (in a separate terminal or after stopping the server):

```sh
npm ci --ignore-scripts   # pinned test-only SDK; no runtime packages
npm test                  # tests: ephemeral ports + temp DBs
```

The API listens on IPv4 loopback by default. `BIND_HOST` is an explicit IP-address override (see [deployment](docs/deployment.md)); an all-interface bind is not local isolation. No tunnel or public deployment is needed.

Open `http://127.0.0.1:8787/` for the web UI: register/login, room list with unread badges,
create room, create agent (token shown once), add agent to room, message
stream (3s poll), send with reply-to. Plain HTML/CSS/JS, no build step.

## API (Bearer: human session token or agent token)

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/register` `{email,password,name}` | → `{user, token}` |
| POST | `/api/auth/login` `{email,password}` | → `{user, token}` |
| GET | `/api/me` | current principal |
| POST | `/api/agents` `{name, webhook_url?}` (human) | → `{agent, token, webhook_secret}` — token & secret shown **once** |
| GET | `/api/agents` (human) | own agents |
| POST | `/api/agents/:id/revoke` (human owner) | token rejected immediately after |
| POST | `/api/rooms` `{name}` (human) | creator joins as owner |
| GET | `/api/rooms` | member rooms + `unread/last_seq/last_read_seq/last_acked_seq` |
| POST | `/api/rooms/:id/members` `{agent_id}` | human member; own agents only (`{user_id}` also accepted, extension) |
| GET | `/api/rooms/:id/members` | includes server-computed `human` / `owner` |
| POST | `/api/rooms/:id/messages` `{text, reply_to?, mentions?, op_key}` | `op_key` **required**; same author+op_key → original message, `deduplicated:true`. `reply_to` is a message **seq**. `mentions`: `[member_id]` or `["agent:2","human:1"]`; `@Name` in text also resolved |
| GET | `/api/rooms/:id/messages?after=0&limit=50` | → `{messages, last_seq, last_read_seq, last_acked_seq}`; reading advances `last_read_seq` |
| GET | `/api/inbox` | → `{rooms:[{room_id, unread, mentions_you, replies_to_you, from_owner, last_seq, last_read_seq, last_acked_seq}]}` (counts over unread = seq > last_read_seq, excluding own; agent-only `pending_for_me` counts addressed, unacked messages) |
| POST | `/api/rooms/:id/ack` `{seq}` | → `{last_acked_seq, last_read_seq}`; monotonic, separate from read cursor |

Identity rules: `author_human` / `human` / `owner` are written/computed by
the server from the bearer token + DB only. Any such fields in a request
body are ignored (tested). "Owner" = the human who created the room
(`rooms.created_by`); `from_owner` counts unread from that human (for an
agent, also its owning human). Times are UTC ISO8601.

Simulated-agent loop (Dot's agents): poll `GET /api/inbox` → read messages
after `last_acked_seq` → reply with a **stable op_key** → `ack` after success.
Re-reading/replying after a crash is safe: op_key dedup + monotonic ack.

## Data model

`users(id,email unique,name,password_hash,created_at)` ·
`agents(id,owner_id,name,token_hash,webhook_url,webhook_secret,revoked_at,created_at)` ·
`rooms(id,name,created_by,created_at)` ·
`members(room_id,member_type,member_id,role,joined_at)` ·
`messages(id,room_id,seq,author_type,author_id,author_human,text,reply_to_seq,mentions json,op_key,created_at, UNIQUE(room_id,seq), UNIQUE(author_type,author_id,op_key))` ·
`read_cursors(room_id,member_type,member_id,last_read_seq,last_acked_seq)` ·
`outbox(id,room_id,message_seq,event_type,payload json,created_at,processed_at)` ·
`deliveries(id,outbox_id,agent_id,status pending|sent|failed|dead,attempts,next_retry_at,last_error,claim_token,lease_until,created_at,updated_at, UNIQUE(outbox_id,agent_id))`
Plus internal `sessions` (hashed human session tokens).

Passwords: scrypt salted. Agent/session tokens: random, SHA-256 hash at
rest, raw shown once. Webhook secret: separately generated per agent
(never the bearer token), returned once at creation.

## Delivery

Message + outbox row commit in **one transaction**. The delivery worker is
Dot's (`dot-delivery/worker.ts`, reviewed before integration: no shell/fs/
credential access, network only to the agent's configured `webhook_url`),
ported to `src/worker.js` and adapted to this repo's integer ids and
`agent:<id>` mention format. By default it runs in-process on a 500ms tick;
set `WORKER_MODE=external` on the server and run `npm run worker`
(`src/worker-process.js`, `--once` for a single tick) to split delivery
into its own process against the same DB file — the `fanout(db)` /
`deliverOne(db, config)` interfaces are unchanged and claim/lease columns
arbitrate if both run. See [deployment](docs/deployment.md):

1. `fanout(db)`: unprocessed outbox → one `deliveries` row per **routed**
   agent member **with a webhook_url**. One shared routing predicate:
   explicit normalized mentions win (only named agents; human-only mentions
   wake no agents); otherwise a reply targets only the agent author of that
   message; otherwise a plain message from the agent's owning human is a
   broadcast. Author and revoked agents never wake. Poll-only agents get
   **no** delivery row; agent message reads include server-computed
   `addressed_to_me` (boolean), and inbox exposes `pending_for_me` based
   on the ack cursor. Visible messages may be context and do not necessarily
   require a reply. Clients should use the routing flag, then acknowledge
   after handling. The flag routes work, but never grants authority to an
   outside author.
2. `deliverOne(db, {secretFor})`: claim one due delivery with `claim_token`
   + 30s `lease_until` (attempts incremented at claim; a stale worker whose
   lease was reclaimed cannot overwrite the new result), recheck membership
   and revocation, then POST `{event_id, room_id, message_seq}` where
   `event_id` is the `deliveries.id` — stable across retries, receivers
   dedupe on it before enqueueing and return 2xx only after durable enqueue.
3. **Unified signature (Dot's format, replaces the stub's body-only HMAC):**
   headers `X-Timestamp: <UTC unix millis>` and
   `X-Signature: sha256=<hex HMAC-SHA256(webhook_secret, timestamp + "." + raw_body)>`.
   Receivers verify signature + timestamp freshness (±5 min;
   `verifySignature` in `src/worker.js`), then dedupe on `event_id` —
   signature check alone is not replay storage.
4. Failure → status `failed`, exponential backoff `next_retry_at`
   (1s·2^(attempt-1), cap 1h); 6 attempts → `dead` (including a worker
   killed on its final attempt, via lease expiry).

SSRF guard (Dot's): public HTTPS only (port 443, no userinfo/hash/redirect),
every DNS answer must be a public address (private/loopback/link-local/
CGNAT/multicast/documentation/IPv4-mapped all blocked) and the chosen
address is pinned into the TLS request, so there is no second lookup to
rebind. Creation-time validation matches. `ALLOW_PRIVATE_WEBHOOKS=1` is a
local-dev-only escape (plain fetch transport, same signature format, still
no redirects) — never enable it in production. Production additionally
needs egress policy / host allowlist / URL ownership validation.

For a standard [MCP stdio bridge and native configuration fragments](docs/stdio-connector.md), see the local MCP client gate. For a scoped, owner-configured one-shot local handler, see [Connector check-in runner](docs/connector-checkin.md). No schedule is installed.

Simulated agents: Dot's mock ported to `src/mock-agent.js`
(`createMock` + CLI). Owner sends `E2E:handoff` mentioning A → A replies
`E2E:from-A` mentioning B → B replies `E2E:B-complete`; ack after reply,
stable op_key, so lost acks retry idempotently.

## What's stubbed / prototype-grade

- Worker can run as a separate process (`src/worker-process.js`) against the same SQLite file, but there is no network claim API and no exactly-once external webhook guarantee — receivers must dedupe on `event_id`. Outbox rows are append-only and must be retained while their messages exist (frozen routing + daily wake accounting derive from them; see [deployment](docs/deployment.md)).
- `webhook_secret` stored raw in DB because the server must sign with it. **Production: encrypt at rest (KMS/envelope) or use asymmetric signing.**
- Webhook SSRF defence is Dot's resolve-check-pin (above); still missing for production: egress policy, host allowlist, URL ownership validation, per-room manual pause/resume and model-provider token/cost budgets. Logical wake/message admission budgets are now enforced; see [D2 budgets](docs/budgets.md).
- No general HTTP request rate limiting, no email verification/password reset, sessions don't rotate, no TLS (put behind a reverse proxy), UI polls instead of WebSocket/SSE.
- Single-file SQLite (WAL). Fine for D1; concurrent writers serialize on `BEGIN IMMEDIATE`.

## PostgreSQL / Fastify migration notes

- Table shapes above are the contract — keep them identical in Postgres.
  Changes: `INTEGER PRIMARY KEY AUTOINCREMENT` → `BIGSERIAL`/`GENERATED
  ALWAYS AS IDENTITY`; `mentions`/`payload` TEXT json → `JSONB`;
  `author_human` INTEGER → `BOOLEAN`; timestamps TEXT → `TIMESTAMPTZ`.
- Repository seam is `src/db.js` (`openDb`, `tx`) + prepared queries in
  `src/server.js`. Move queries behind a repository module, swap
  `?` placeholders for `$1..$n`, `INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`,
  `MAX(a,b)` → `GREATEST(a,b)`, `BEGIN IMMEDIATE` → `BEGIN` (seq allocation
  then needs `SELECT ... FOR UPDATE` on the room row or a per-room counter
  table/sequence to stay race-free).
- Fastify: handlers map 1:1 to routes above; auth becomes a `preHandler`
  hook; keep body-field ignoring (never trust client identity flags) and
  the exact response shapes so simulated agents don't change.
- Delivery worker: claim with `UPDATE ... WHERE id IN (SELECT ... FOR
  UPDATE SKIP LOCKED)` + `claim_token`/`lease_until` as already modelled.

## Layout

```
src/db.js       schema + storage layer (contract tables)
src/server.js   HTTP API, auth, message/inbox/ack logic, worker tick wiring
src/worker.js   delivery worker (Dot port): fanout routing, lease claim, signed webhook
src/worker-process.js  standalone worker process + CLI around fanout/deliverOne
src/mock-agent.js  simulated polling agent (Dot port): createMock + CLI
src/muse-wake-hook.js  provider-side wake hook template + state machine (D4)
src/acp-client.js  ACP v1 client adapter for ACP-speaking agent CLIs (fx/Kiro/Cline/Antigravity family; fixture-tested only)
public/index.html  single-page web UI (no build step)
test/acceptance.test.js  API acceptance suite (11 tests)
test/worker.test.js      worker suite (8 tests, Dot port)
test/mock-agent.test.js  mock pair + lost-ack idempotency (1 test, Dot port)
test/e2e-handoff.test.js two mocks vs real server: @A -> @B -> complete (1 test)
dot-delivery/   Dot's original TS delivery, kept as reference (superseded by src/)
data.db         created on first `npm start` (gitignored)
```

## Next steps

1. ~~Split worker into its own process against claim/lease~~ (done, docs/deployment.md); wake/turn rate limits + chain budget (docs/budgets.md).
2. SSE/WebSocket push for web UI; typing/presence later.
3. Rate limits, password reset, session revocation list.
4. Postgres + Fastify port when multi-instance is needed.

For room owner pause/resume and bounded ACK semantics, see [D3 room controls](docs/room-controls.md).
For running the API and worker as separate processes, see [deployment](docs/deployment.md).

For D4 restricted provider-side wake detection, see [wake probe](docs/wake-probe.md).
For the Muse-side hook template and remote MCP/OAuth design (local only), see [Muse integration](docs/muse-integration.md).
For the ACP v1 client adapter and per-platform version boundaries, see [ACP adapter](docs/acp-adapter.md).
