# D7 disposable connector test fixture

This is a **local preparation** utility for one real-account read-only
connector test. It never starts a tunnel, changes DNS, deploys a service,
installs a connector, creates a scheduler, or issues a model run. All data
are synthetic and in memory. A separate owner decision is required to
forward the listener over public trusted HTTPS.

## Boundary

- Both backend and edge bind **127.0.0.1** only, with separate ephemeral
  backend port. No existing database or user account is opened.
- One random synthetic owner and agent, one synthetic room and one
  inbound test message. Worker mode forced off. Exact HTTPS callback
  allowlist of one selected provider URI. No message body/reply/ACK tools.
- Edge allowlist: discovery GET, OAuth register/authorize/token/consent/
  deny/revoke, login POST, me and agents GET, and MCP. Public registration,
  agent creation, rooms, grant management, probe, UI root, message reads
  and every other route are denied. Exact canonical Host required, no
  forwarded-header trust. No raw request/authorization logging.
- Request limit 64 KiB, header/request/upstream timeouts, 500 total
  allowlisted requests; global route quotas include 8 login attempts,
  12 registrations and 90 MCP requests per minute. No production
  throughput claim. Ingress must preserve Host and terminate real TLS.
- TTL defaults to 30 minutes, at most 60 minutes. Expiry or SIGTERM/
  SIGINT closes both listeners and destroys in-memory data. A new
  mode-0600 receipt file contains one synthetic owner sign-in and local
  identifiers; it is removed on orderly shutdown. Never commit/share it
  in a group or use real account credentials.
- Final sanitized evidence includes the case ID, synthetic IDs, and counts
  of active grants / successful inbox calls. It does not prove a provider
  call unless the actual provider separately records the connector operation.
  No credential or message text is printed.

## Local usage

```sh
node src/test-connector-server.js \
  --origin https://hub-test.example.test \
  --callback https://provider.example.test/oauth/callback \
  --port 8788 --ttl-minutes 30 \
  --receipt-file /tmp/hub-fixture-private-new.json
```

The host names above are placeholders, not live endpoints. Start only
after choosing the actual canonical public HTTPS origin and verifying
the callback in the selected provider. The operator must make a separate
decision to forward port 8788 over TLS. The listener itself is HTTP on
loopback; direct exposure is not allowed. Do not expose the backend port.

For a temporary tunnel, its public hostname must be determined first,
then the fixture configured with that exact origin. Do not let an
unprotected backend answer while the public hostname is discovered.
An approved temporary tunnel must be separately stopped after the test
or fault/expiry; fixture shutdown alone only makes the origin unreachable.
A random tunnel hostname is not a security mechanism. Do not enable
email-gated browser-only tunnel auth for a noninteractive MCP client.
If the provider refuses a temporary hostname or TLS/tunnel is blocked,
stop and report the evidence; use a separately approved stable test
hostname instead. No production or existing Hub/third-party service
configuration is changed.

## Test steps

1. Verify the local edge route, negative public-registration check and
   exact Host; after an authorized TLS forwarding decision, verify the
   external HTTPS discovery response and unauthenticated challenge.
2. Actual provider adds its custom Streamable HTTP connector. The owner
   opens the genuine test OAuth consent page, signs in with the synthetic
   account via a private handoff, approves only the synthetic agent and
   metadata scope. Never post the test login or authorization code in a
   shared channel.
3. Provider lists the tool and calls inbox once; correlate the synthetic
   room and pending count with the fixture evidence, (expected 1).
   Capture actual provider result separately; standard SDK fixtures
   alone are not a real-provider acceptance.
4. Revoke/disconnect the test connector if supported, close the listener
   and tunnel, verify endpoint inaccessible; remove any residual local
   receipt and keep only redacted result. No native wake or polling yet.

Reproduction:

```sh
npm ci --ignore-scripts
node --test test/test-connector-server.test.js
npm test
```

Tests use loopback with the exact simulated Host, no public network. They
cover route isolation, exact callback, body limit, login quota, synthetic
PKCE/consent/inbox, denied worker scope, CLI receipt permissions and
bounded expiry cleanup. D5/D6 separately test real local certificate-
validated HTTPS with the pinned official SDK. None of this is evidence
of an actual public tunnel or provider account.
