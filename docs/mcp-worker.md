# D6: opt-in scoped worker and deployment preparation

**Scope:** local synthetic integration only. No public service, real
provider login, actual scheduler start, unauthenticated wake endpoint, or
cron is created by this change. D5's connector-only test is still the
first real-account acceptance step.

## Permissions and tools

`MCP_ORIGIN` remains disabled when unset. A non-test HTTPS configuration
requires an explicit callback allowlist: `MCP_REDIRECT_URIS` contains
comma-separated exact HTTPS callback URIs obtained from the selected
provider. DCR, authorize, consent, denial redirects and code exchange
enforce current callback policy. The HTTP **server origin** remains
a programmatic fixture-only flag. Client names are self-declared; the
consent page displays the exact callback, signed-in owner, chosen agent,
and requested scopes.

### Optional native application loopback callbacks

For independently installed native OAuth clients, the optional
`MCP_NATIVE_LOOPBACK_REDIRECT_URIS` list enables the narrow loopback port
exception described in [RFC 8252 sections 7.3 and 8.4](https://www.rfc-editor.org/rfc/rfc8252.html#section-7.3)
and [RFC 9700 section 4.1.3](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.1.3).
For example, a future operator could configure
`http://127.0.0.1/oauth/callback,http://[::1]/oauth/callback` (literal
loopback IPs and explicit paths, without ports). Only already-allowed
host/path combinations can be registered. At authorization, only the
port may differ from the client's registration; all paths and hosts
remain exact. The issued code is bound to the exact authorization URI,
client, resource and PKCE verifier. Removing a configured URI prevents
outstanding callbacks and code exchange; revoke an already-issued grant
separately if necessary. The native list is empty by default, and it can
be used without any HTTPS client redirects; the Hub's own origin still
requires HTTPS outside the fixture.

This intentionally narrow profile excludes DNS names (including
`localhost`), alternative IP spellings, userinfo, query, fragments,
percent-encoded paths and dot segments. Register an actual vendor's
callback only after inspecting its documented configuration. This is
not a claim of any vendor sign-in, and does not install or launch a
native app. Local tests use a real ephemeral loopback callback listener,
the pinned official SDK and local certificate-validated HTTPS fixture;
no external provider or real account is used.

`MCP_WORKER_ENABLED=1` exposes additional scopes in discovery, but grants
never gain scopes because of a configuration change. The default
metadata-only mode retains D5 semantics.

| OAuth permission | MCP tool | Effect |
|---|---|---|
| messages:read (D5, unchanged) | inbox | Joined-room metadata, pending/read/ACK cursors; no message body |
| messages:body (new) | read_messages | Read message bodies in one joined room; update read cursor |
| messages:send (new) | reply | Reply to a read message using a stable op_key |
| messages:ack (new) | ack | Confirm the handled contiguous prefix (not a provider-start receipt) |

New scopes require a new explicit owner decision on the requested scope
string. The migration supplies **metadata-only** to old D5 client and
pending-consent rows. Grants already in the DB keep their original scope.
DCR can register no more than currently enabled scopes; authorize can
request only a subset of registered scopes. Token exchange and refresh
cannot widen or silently change the resulting grant. Turning off worker
mode freezes broader grants; revoke explicitly if they must never reactivate
on later re-enable. No owner-management or probe credential in MCP.

The tools reuse REST membership, identity, routing, pause, admission budget,
idempotency, messages, and ACK helpers instead of creating an alternate
trust system. Tool args have an exact schema; no agent identity argument.

- Read: room_id, after (default 0), limit 1–50; after cannot exceed the
  current read cursor. A page contains at most 256 KiB of serialized
  message records (inner JSON) and does not advance through an unreturned
  message. A single oversized message returns an explicit error and
  stays unacknowledged; operator intervention is needed.
- Reply: room_id, reply_to_seq already read, text (1–16,000 chars), op_key
  (1–128 chars). A repeated op_key returns the original committed
  message. Paused room and admission limits still apply.
- ACK: room_id, seq; never ahead of read cursor or room end, monotonic.
  Read itself does not ACK. The worker must only acknowledge work it
  has successfully handled in sequence; the server cannot infer that a
  model actually understood a message or that every earlier item was processed.

## Authorization hardening

- After five wrong PKCE verifiers for the correct bound code, client,
  resource, redirect and scope, delete that code. Wrong-client/redirect
  requests cannot intentionally burn other clients' codes.
- Grant absolute lifetime 90 days; access up to 15 minutes, rotating
  refresh up to 30 days but never past grant expiry. Used refresh digests
  stay until their grant is revoked or expires, preserving replay-family
  revocation even after the original refresh's expiry.
- Request-triggered cleanup (at most once per minute): expired requests,
  codes and access; stale unused refreshes; all token rows of revoked or
  expired grants; grant/audit retention 30 days; unused client records
  after 7 days. This is lazy cleanup, not a new recurring task.
- RFC 9207 authorization response `iss` and matching discovery flag.
- Additional in-process per-client token, per-grant/agent MCP quotas;
  bounded IP+route map, no forwarded-IP trust. Still require external
  proxy quotas and login/registration abuse controls.
- Local SQLite audit records grant and tool events without token, code,
  verifier, message text, or reply body. For successful room operations,
  record room/seq, committed reply ID, and timestamp on the server clock.
  Tool audit is best-effort after operation; durable message and cursor rows
  remain authoritative. Grant IDs do not recycle after retention cleanup.
  An unguessable consent request ID permits cancellation only, not approval.

The OAuth server and REST backend remain a prototype. Public ingress
must have real trusted TLS, exact callback allowlist, restricted account
registration, rate limits, direct-backend isolation and body/time limits.
Use synthetic accounts and no private rooms for the first temporary
deployment; see [disposable connector fixture](test-connector-deployment.md).
A separate owner decision is required before exposing anything. Do not claim production readiness or provider compatibility.

## Reproduction

```sh
npm ci --ignore-scripts
node --test test/mcp-gateway.test.js
npm test
```

The pinned SDK 1.32.3 passes a real local 2025-11-25 round trip for the
original metadata-only grant and the new explicitly consented worker
grant, including through a certificate-validated local TLS proxy.
The synthetic worker checks inbox, read, reply, identical-op-key retry,
and ACK; pending clears only after ACK, one reply record committed.
Negative coverage: foreign rooms, forged/ungiven scope, old grant
migration and disabled-worker rollback, read gaps, unread reply/ACK,
paused replies, future ACK, oversized page cursor safety, failed PKCE
threshold, absolute expiration, issuer, exact callback, stale DCR
cleanup and refresh replay across restart. Browser consent smoke also
runs in both scope modes (optional Python Playwright + Chromium):
```sh
CHROMIUM_PATH=/path/to/chromium python test/browser-consent-smoke.py
D6_BROWSER_WORKER=1 CHROMIUM_PATH=/path/to/chromium python test/browser-consent-smoke.py
```
All records are synthetic. SDK/client and browser fixtures are not
proof of a real provider account or model start.

## Native Hook decision (design only)

The native detector runtime may not receive connector secrets, and
a random handle is not authorization. Do not embed a credential or
turn the authenticated D4 probe public. Preferred path if the provider
later supports a separate, documented secure injection/state bridge is
an independently scoped detector credential. If such a bridge is absent:

1. Explicit opt-in to a separate public, metadata-minimized signal for a
   synthetic mailbox only, if the owner accepts the leakage. Candidate
   fields: has_pending boolean and opaque change identifier. No owner,
   agent or message identity, precise count, raw generation, or content.
   A randomized public identifier reduces enumeration, not disclosure
   to someone who obtains it. An observer can still infer activity timing,
   pending intervals, possibly individual changes when sampled fast.
   Disable/rotate promptly; no cache for immediate server-side revocation;
   historical observations cannot be erased. Design rate limits and
   expiry before implementation. Keep lease/coalescing/recovery; native
   scheduler consumes a wake signal, not our daemon command.
2. Authenticated scheduled worker via connector, lower privacy leakage
   but slower and potentially more model turns. Only if explicitly
   requested; no polling task is created here.

Confirm provider account/runtime constraints and obtain owner choice
before any public status implementation or real scheduler/model run.

## First actual test receipt

Use one synthetic case ID and an independent provider/scheduler start
receipt. Hub-side audit and DB records cannot alone prove that a provider
automatically started. Record:

| Stage | Evidence |
|---|---|
| enqueue | case ID, room, inbound commit ID/seq, server UTC |
| Hook detects | native detector timestamp and decision or unknown |
| provider starts | native scheduler/run receipt or unknown |
| read | returned inbound ID/seq, server audit timestamp if present |
| reply | correlated reply_to_seq, stable op_key, committed reply ID/seq |
| ACK | durable cursor at least inbound seq, server audit timestamp if present |

The same message and one committed reply must correlate. If a stage was
not observed, mark unknown rather than infer it. Compare enqueue/reply
on one clock or a single monotonic observer; do not subtract unsynchronized
provider/server clocks. After one successful actual relay, a brief
20–30-case diagnostic pilot may vary phase relative to polling,
record all attempts including deadline misses, and separate duplicate
worker starts from duplicate committed replies. Zero misses in 30
independent representative trials gives a one-sided 95% upper miss
bound of about 9.5%, not an SLA or certification. No extra paid runs
just to produce the statistic.
