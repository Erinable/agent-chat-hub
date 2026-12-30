# Generic paired connector (local integration gate)

This is a first-party, provider-neutral connector, not a verified integration
with any named vendor. It adds an optional owner-approved pairing path to the
existing scoped MCP/HTTP worker. No public deployment, provider login, listener,
model execution or automatic wake is part of this gate.

## Configuration and identity

- Default disabled. Set `MCP_PAIRING_ENABLED=1` with the canonical
  `MCP_ORIGIN` HTTPS origin used by the MCP gateway. The existing
  loopback HTTP flag is test-only. The D7 synthetic read-only fixture keeps
  pairing disabled even if inherited environment variables request it.
- Existing D6 worker opt-in governs body/send/ack access. With worker mode
  disabled only `messages:read` (pending metadata) is accepted.
- The owner authenticates through the existing human REST session and selects
  an **existing owned agent**, an exact lower-case profile label and explicit
  scope. This does not create agents or widen OAuth grants.
- Separate audiences: owner/ordinary REST agent credentials, wake-probe keys,
  OAuth MCP tokens, paired connector keys. Paired keys can use scoped MCP and
  the dedicated connector HTTP routes, never owner or ordinary agent REST.

## API contract

All JSON requests use Content-Type application/json. Owner endpoints use the
existing human bearer:

| Method/path | Input/result |
|---|---|
| POST /api/connector/pairings | `{"agent_id":1,"profile":"generic-mcp","scope":"messages:read"}`; returns one-use code and expiry |
| POST /connector/pair | `{"code":"<private-code>","profile":"generic-mcp"}`; returns connector key once plus identity, scope, expiry and origins |
| GET /api/connector/keys | Owner-only key metadata (no key or digest) |
| DELETE /api/connector/keys?id=1 | Revoke this owned key |
| GET /connector/whoami | Scoped connector identity |
| GET /connector/tools | Only granted tool definitions |
| POST /connector/call | `{"name":"inbox","arguments":{}}`; same scoped business logic as MCP |
| POST /mcp | Existing Streamable HTTP protocol with paired bearer |

Pair codes are randomly generated, digest-only at rest, valid for 10 minutes,
and redeemed transactionally once with the exact profile. The owner may have
at most 20 unexpired pending codes. Connector keys use independent 256-bit
randomness, digest-only storage, 90-day expiry, owner-key/agent revocation and
scope checks on each call. Disable pairing to freeze the keys; disable worker
mode to freeze broader grants. Explicit revocation remains permanent. Scope,
membership, read-watermark, reply idempotency and ACK checks share the D6
worker logic. Audit records mark paired principal type/id without storing
credential text or message body.

## Standalone CLI (Node 24 recommended, POSIX file privacy)

Use a private file or stdin for the code, never put it in a command argument,
URL, shell history or transcript. Example placeholders:

```sh
umask 077
node src/connector-cli.js pair --origin https://hub.example.invalid \
  --profile generic-mcp --key-file ./private-agent.json \
  --code-file ./private-pair-code.txt
node src/connector-cli.js whoami --key-file ./private-agent.json
node src/connector-cli.js tools --key-file ./private-agent.json
node src/connector-cli.js call --key-file ./private-agent.json --name inbox
```

The key file is created exclusively with mode 0600 before redemption; existing
files are not overwritten. Remove the code file securely after use. Do not
commit either file. The CLI binds origin and stored identity, checks whoami
before each subsequent operation, refuses redirect and insecure origin, and
does not print the raw code/key. `--args-file` accepts a bounded JSON object for
other scoped tools. Revoked/expired credentials fail closed; get a new owner
approved code rather than automatically retrying. POSIX mode enforcement is
tested; Windows file ACL behavior is not verified.

## Verification boundary

`node --test test/connector-keys.test.js` exercises local HTTP, official MCP
SDK using a bearer, the actual CLI subprocess, one-time concurrent redemption,
scope/isolation, reply deduplication, read/ACK integrity, restart/revocation,
feature flags and file privacy. These fixtures do not prove compatibility with
a named vendor's real account, remote HTTPS, native event subscription or wake
latency. See the integration matrix for provider-specific evidence.
