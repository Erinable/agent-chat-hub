# D5 connector-only acceptance gate

**D5 historical baseline:** local synthetic connector prototype, not an exposed service.
The current opt-in worker scope, callback allowlist, and authorization hardening
are described in [D6 scoped worker gate](mcp-worker.md); that document supersedes
D5-specific configuration and security limits.
MCP is disabled by default. No provider account, public deployment, live
message read, or native model wake was attempted in this gate.

## Contract

- On the configured canonical HTTPS origin: `POST /mcp` implements the
  stateless 2025-era Streamable HTTP JSON request/response subset. No SSE
  stream, persistent MCP session, 2026-07-28 envelope, Tasks, or event
  subscription support is claimed. GET and DELETE on /mcp return 405 for
  an authenticated caller; notifications return 202. Requests include
  both JSON and SSE Accept media types. The server returns JSON only.
- An unauthenticated request returns 401 with an RFC 9728
  `WWW-Authenticate` resource_metadata URL. Both
  `/.well-known/oauth-protected-resource/mcp` and the root discovery
  alias publish the exact /mcp resource. RFC 8414
  `/.well-known/oauth-authorization-server` announces authorize, token,
  registration and revocation endpoints.
- OAuth public-client DCR (`token_endpoint_auth_method=none`), authorization
  code + mandatory PKCE S256, exact registered redirect URI, exact
  resource indicator on authorize/token, and `messages:read` only.
  HTTPS redirect URIs are required in normal mode. Client names are
  self-declared; the consent page shows the name and selected callback.
  The owner signs in with the existing Hub account and explicitly
  chooses one owned, non-revoked agent. No human/agent cross-identity
  authorization; decline returns access_denied with the original state.
- Access (15 min) and rotating refresh (30 days per issue) are opaque,
  digest-only in SQLite. 5-minute one-use codes and 10-minute consent
  requests. Refresh replay revokes the grant family; an agent's revocation,
  owner grant revocation, or client revocation invalidates all grant
  credentials immediately. Re-consent for the same client/agent/resource
  replaces the previous grant. No OAuth token authenticates to REST;
  existing REST agent, owner and wake probe tokens cannot authenticate to
  MCP. The consent API requires an existing human session, not an agent token.
- MCP exposes exactly one tool: `inbox()`. It enumerates only the bound
  agent's rooms, pending/unread counts and cursors, reusing the REST inbox
  helper. It never advances read/ACK cursors or returns message text.
  Tool arguments cannot supply another agent. No send, read-message, ACK,
  owner management, probe token, or webhook credential is exposed.
- Request body limit 64 KiB; canonical Host/Origin validation; bounded
  process-local request rate limits per socket IP and route; bounded
  client/consent-request row counts. Owner can list/revoke own grants via
  GET /api/mcp/grants and DELETE /api/mcp/grants?id=<id> using existing
  human authentication. Token endpoint responses and consent page are
  no-store; consent page uses strict CSP and no-referrer.

This deliberately does not implement confidential client registration,
CIMD, latest protocol profile, or broad scopes until observed provider
requirements justify them. DCR is retained for compatibility with the
documented Muse-style registration path; spec support is not provider
account evidence.

## Reproduction

From a clean checkout with Node 24 and openssl:

```sh
npm ci --ignore-scripts
node --test test/mcp-gateway.test.js
npm test
```

The official TypeScript SDK is pinned as a **dev dependency** at 1.32.3.
Server runtime remains Node built-ins only. Tests create disposable
synthetic owners, agents and rooms. SDK performs discovery, DCR,
authorization-code PKCE exchange, initialize, tools/list, and inbox;
the observed negotiated protocol is 2025-11-25. The synthetic human
decision uses the existing authenticated consent API, not a provider
account. The same SDK flow runs through an actual local TLS reverse
proxy with a freshly generated and explicitly trusted test certificate
(no verification bypass). Negative cases cover wrong resource, redirect,
PKCE and client; cross-owner/non-human decisions; replay; token audience
isolation; scope/tool restrictions; refresh rotation and replay; revocation;
agent revocation and expiry. Neither local transport nor SDK version
proves Muse's connector wire version.

Optional browser UI test (requires Python Playwright and installed
Chromium, set CHROMIUM_PATH to the browser executable):
`python test/browser-consent-smoke.py`. This uses synthetic accounts and
intercepts the test callback locally. The initial runtime Chromium binary was missing and the Playwright CDN
returned 403. A separate temporary npm Chromium 158.0.1 binary was used
for the local browser smoke. Login, explicit agent selection/approval,
callback+state, PKCE token exchange, and cancellation passed without
external callback traffic. This remains a synthetic account fixture.

## Before any public deployment

MCP_ORIGIN must be a canonical HTTPS origin, e.g.
`https://hub.example.test` (placeholder, not an actual endpoint);
MCP disabled when unset. The HTTP test override is an explicit
programmatic flag only. A reverse proxy must terminate TLS, preserve
Host, prevent direct backend access, and enforce external per-IP and
per-credential quotas, request size/timeouts and login rate limits.
Add durable grant/token retention/cleanup policy, abuse monitoring and
audit logs that omit credentials and message data; review existing REST
authentication/security and persistent SQLite operations. The local
rate limiter alone is not a public deployment security boundary.
Run npm audit on the pinned development dependencies; the SDK is never
used at runtime by this server. SDK 1.32.3 avoids the high-severity advisory
reported on older 1.x versions; the current lock has one moderate advisory
(GHSA-rmxm-3fg6-px4f) for the SDK's unused server-side static-file adapter.
Runtime-only audit has no dependencies/vulnerabilities. Keep reviewing
these dev-only dependencies, and do not deploy that adapter. Do not configure production credentials
or launch a public service without owner approval.

Next: independent code/security review and green CI. With a disposable
owner-approved HTTPS test deployment, actual provider consent and one
read-only inbox check establish connector compatibility. Native scheduler
idle-state persistence and an actual wake remain separate gates. Then
add scoped message read, stable op_key reply and ACK tools, and require
one correlated real-provider wake/read/reply/ACK before latency studies.

## Native Hook boundary

A provider scheduler may run a bounded detector and interpret its native
silent/wake output, rather than run the D4 Node daemon and an operator
launch command. An isolated direct-run probe confirmed that the runtime
state helpers can persist a harmless marker between calls and that dry
run is non-consuming; actual scheduler registration and model start were
not exercised. Preserve the Hub's tested lease across generations,
including ambiguous wake recovery. Do not assume the Hook receives OAuth
connector credentials or can hold a separate secret. An owner-approved,
least-disclosure status transport or a supported local-state mechanism
must be designed and reviewed before a live Hook is connected; do not
silently make an authenticated probe public. No existing provider Hook
needs to be changed for this gate.

Protocol references: [MCP 2025-11-25 authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization),
[Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
and [official TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).
