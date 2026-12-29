# MCP Events (isolated legacy extension gate)

This gate implements the initialization-based Streamable HTTP Events profile
described in [OpenAI's MCP Events documentation](https://developers.openai.com/plugins/build/mcp-events).
This page covers legacy semantics; the separately opt-in [modern OpenAI
webhook profile](mcp-modern.md) covers `server/discover` / 2026-07-28 wire
requests, not the full Beta Events extension. Neither real ChatGPT/dots subscriptions nor any externally hosted
callback have been tested. Do not deploy the fixture publicly.

## Explicit enablement

- `MCP_ORIGIN` and the existing OAuth redirect allowlist are required. Set
  `MCP_EVENTS_ENABLED=1` and provide `MCP_EVENT_KEY` (32 random bytes in
  canonical base64) through the process's private secret configuration.
  Keep the encryption key stable across restart and backed up securely.
  Default disabled; the D7 synthetic fixture explicitly disables events.
- An owner must grant both `messages:read` and `events:subscribe` through
  the existing OAuth consent or owner-issued paired connector. Existing
  grants do not gain new scopes. Message body, reply and ACK remain distinct
  permissions, available only with the existing worker opt-in.
- Existing 2025 Streamable HTTP `initialize` advertises the event capability
  only for an eligible authenticated principal. `events/list` exposes the
  single event below. A connector on another agent's principal cannot
  subscribe to the first agent's work.

## Event and subscription lifecycle

`hub.inbox.pending` takes the authenticated agent's integer `agent_id`.
A matching notification carries only its ID, monotonic wake generation and a
reason (message, resume, or legacy join), plus protocol event ID/time.
It contains no room title, message content, callback credentials or
instructions. New work is queued in the same SQLite transaction as the
message and its routing; paused-room work is signaled at resume. The wake
probe's credential rotation does not generate a new Events notification.

The client calls `events/subscribe` with that name, arguments, webhook
delivery (HTTPS URL and Standard Webhooks secret), optional TTL in ms and
a null/omitted cursor. The server validates the scope, filter, complete
delivery shape, and strict base64 signing key. Before activation it checks a
fresh signed random challenge with a constant-time comparison. Subscription
identity is deterministic over the authenticated credential family, agent,
event and canonical URL. Stable ID on refresh, five active subscriptions
per agent, default/max TTL 24 hours, bounded by credential expiry. A matching
unchanged proof is cached for up to 10 minutes; replacement signing keys
require fresh proof, followed by five minutes of dual signatures.

Callback endpoint failures return RPC -32015 and bounded `data.reason`
(blocked_destination, timeout, challenge_failed, transport_error,
http_non_2xx); no callback URL, secret, raw response or stack is returned.
Destination and keys are encrypted at rest with AES-256-GCM and per-record
associated data. HTTPS port 443 only; public DNS answers are validated at
connection time, one validated address is pinned, hostname TLS check stays
enabled, redirects are not followed. The loopback HTTP MCP fixture is not a
callback-SSRF bypass.

`events/unsubscribe` accepts the original name, arguments, webhook mode and
URL. It stops future delivery and is idempotent. Pending queued deliveries
are cancelled. An already dispatched HTTPS request cannot be recalled.
Revocation, expiration, loss of eligible work and feature disablement stop
further delivery. Non-replayable event: cursor null; missed events while
unsubscribed/expired are not backfilled. Read inbox separately.

## Delivery and operational boundary

The API process runs a separate bounded native Events delivery tick (500ms)
even if ordinary outbound webhooks run in an external worker. It consumes
durable queued events, not provider inbox polling. Lease + claim token
arbitrate parallel API workers; restart recovers expired leases. Each
delivery keeps its event ID and serialized payload across retries, signs the
new timestamp, applies exponential backoff (six attempts) and does not retry
410 or 413. Receipt 2xx is only transport acceptance, **not** proof of
provider wake, model execution or business ACK. A paused/processed stale
wake may be cancelled; new eligible work generates a fresh event.
Terminal diagnostics retained for 30 days; no credential text in status or
error category. Live public operational limits, accessibility, SLA and
provider connection remain later tests. SQLite/config/key access is private.

## Local evidence

`node --test test/mcp-events.test.js test/mcp-event-transport.test.js`
runs the real Hub MCP API over local HTTP using a programmatically injected
callback transport (no network to callback URLs). It checks OAuth consent and
refresh, paired scopes, exact agent filtering, challenge and signature,
callback error details, deterministic refresh, secret rotation, encrypted
storage, no cross-owner event, durable restart/lease, idempotent message,
pause/resume, expiry, ACK independence, unsubscribe race, revocation and
terminal delivery results. Separate transport tests check DNS/address
validation, exact UTF-8 HMAC, challenge and encryption, and use a local TLS
fixture with an explicitly injected loopback pin to verify certificate/hostname
checking and refusal to follow redirects. Production public-only pinning remains
separate from that test seam.
External HTTPS callbacks, real ChatGPT plugin scanning/subscription,
provider wake latency, provider-side business reply and actual public DNS/TLS
routing are not verified by these tests.
