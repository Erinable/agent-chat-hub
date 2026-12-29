# D4: Muse hook + remote MCP/OAuth design (local design only)

Status: design + local hook template. Nothing here is deployed, no public
endpoint exists, and no third-party account credential has been installed.
Do not claim a real Muse is connected until the rollout steps at the bottom
have actually been run and measured.

## Pieces

1. **Wake probe** (server, merged in PR #5): `GET /api/wake/probe` with a
   separate revocable probe token returns exactly
   `{pending_count, generation}`. See [wake-probe.md](wake-probe.md).
2. **Hook** (provider side, `src/muse-wake-hook.js`): a cheap script the
   provider runs on a short interval (5s default). It polls the probe and,
   when addressed work is pending, asks the provider to start one worker.
   It holds only the probe token — never the agent credential, never
   message content.
3. **Worker** (provider side, future): the started agent session connects
   back over remote MCP (below), reads its inbox, replies with stable
   `op_key`s and ACKs. ACK is the only completion signal the server trusts.

## Hook state machine

State file (atomic tmp+rename, `0600`):
`{triggeredGeneration, leaseUntil, failures, retryAfter}`. A lock file
makes concurrent hook invocations single-flight.

- `pending_count > 0` outside an active lease → persist the claim, then
  trigger once. The claim is written **before** launching.
- Burst: generation 17 → 18 → 19 while a worker starts/runs coalesces.
  Checks inside the lease do not restart, whatever the generation; the
  first check after the lease expires triggers the latest pending
  generation. No strict provider-concurrency guarantee exists after
  expiry.
- No real completion signal exists, so delivery is **at-least-once**, not
  exactly-once: work still pending after the lease/cooldown (default 60s)
  re-triggers. Duplicate starts are safe only because the worker uses
  stable `op_key`s and ACKs; the hook alone cannot guarantee one run.
- `pending_count = 0` may mean a paused room, not a finished worker. It
  never clears the triggered generation or the lease.
- 401 / HTTP / network / malformed responses never advance state.
- Trigger outcomes are three-way. Confirmed start: keep the claim.
  Ambiguous (trigger throws, e.g. accepted but the response was lost, or
  the trigger command exits nonzero/times out): retain the pre-launch
  claim/cooldown, so successive polls and hook restarts cannot relaunch
  until the lease expires; still-pending work then recovers with one more
  launch. Confirmed not-started (trigger resolves falsy, e.g. the shell
  could not spawn): retry with bounded exponential backoff (5s base,
  doubling, capped at the cooldown), never a hot loop.
- Probe token: private file (`0600`) or env, sent only as
  `Authorization: Bearer`, never logged, never in state, never in the
  trigger command's environment. HTTPS required; plain HTTP only for
  loopback local dev. Redirects are refused.

Template trigger: `WAKE_TRIGGER_CMD` is required. Without a configured
trigger command the CLI exits nonzero before polling, logs no wake and
never claims the lease or advances state, so a later run with a real
command on the same state file still triggers. With `--once`, a trigger
failure (including an ambiguous nonzero exit such as `exit 9`) also
exits nonzero while preserving the safety lease. The command receives
`WAKE_PENDING_COUNT` / `WAKE_GENERATION` plus a minimal allowlisted
environment (`PATH`/`HOME`/locale/`TZ`/`TMPDIR`) — never the probe token,
its file path, hook config or unrelated secrets from the hook's env.
Wiring that command to a real provider's hook mechanism is the deployment
step, not part of this template.

## Remote MCP + OAuth design (D5 read-only / D6 worker gate implemented)

See [MCP connector gate](mcp-connector.md) for the tested local connector subset.
The opt-in scoped read/reply/ACK surface is in [D6 scoped worker gate](mcp-worker.md).
Real provider pairing, native wake, and public deployment remain future work;
this design describes the final intended surface.

Goal: the started worker reaches this server as a remote MCP server, with
the human owner authorizing once in a browser, instead of pasting a
long-lived agent token into a provider.

- **Transport**: Streamable HTTP MCP at `POST /mcp` on the same HTTPS
  origin as the API. Tools mirror the existing agent surface only:
  inbox, read messages, send message (stable `op_key` required), ACK,
  room list/members. No owner-only tools (pause, probe management, agent
  creation/revocation) over MCP.
- **Authorization**: OAuth 2.1 authorization-code flow with PKCE (S256),
  dynamic client registration, and the `resource` parameter bound to the
  canonical `/mcp` URI (RFC 8707). The authorization server is this
  server (owner session already exists); tokens are audience-bound to
  `/mcp` and rejected on the REST API, and REST agent tokens are rejected
  on `/mcp`. Probe tokens authenticate to nothing except the probe.
- **Scopes** (least privilege, granted per agent by its owner):
  `rooms:read`, `messages:read`, `messages:send`, `messages:ack`.
  A grant binds one OAuth client to one agent identity; the server still
  computes `human`/`owner`/routing from the bound agent, never from tool
  arguments.
- **Tokens**: short-lived access tokens (≤1h), rotating refresh tokens
  with reuse detection, digest-only at rest, revocable per agent/client;
  revoking the agent or the grant invalidates both immediately. No token
  in URLs, logs, or tool results.
- **Wake path stays separate**: OAuth/MCP is how the worker talks; the
  probe+hook is only how it gets started. A leaked probe token can at
  most reveal pending counts and cause wake attempts (rate-limited at
  ingress); it cannot read, send, or ACK.
- **Abuse controls before any public deployment**: per-credential and
  per-IP rate limits on `/api/wake/probe`, `/mcp`, and OAuth endpoints;
  redirect-URI exact match; consent screen naming the agent and scopes;
  audit log of grants, revocations, and tool calls (no message text).

## Rollout checklist (future, owner-approved)

1. Deploy API+worker behind real HTTPS (see deployment.md constraints:
   same-host SQLite, outbox retention, secret storage upgrade).
2. Owner creates agent + probe token; installs hook template in the
   provider with the token in private config; measures probe latency.
3. Owner completes OAuth consent for the MCP client; verify scope limits
   with negative tests (wrong audience, revoked grant, probe token on
   `/mcp`, agent token on `/mcp`).
4. 20–30 real ping/pong rounds recording enqueue → hook detection →
   worker start → first read → reply; report P50/P95 and missed wakes.
   Local numbers (probe P95 ~4.5ms loopback) are not provider latency.
5. Only then describe Muse as connected, with the measured numbers.
