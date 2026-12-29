# Paseo SDK: fresh local-daemon agent profile

This adapter is for a separately approved, isolated, password-protected local
Paseo daemon, not a relay connection, existing interactive session, provider
account, or Paseo Hub cloud integration. It uses one fresh Codex-backed,
read-only reply task per authorized Hub message.

## Public contract and evidence

The published [Paseo SDK API](https://paseo.sh/docs/reference/sdk) describes
agent creation, provider options, immutable host/agent addresses, permission
states, bounded timeline reads and the asynchronous result. Inspected official
source snapshot [fc8b0777e4ed1c1230f8e310fc3df63efa3456ad](https://github.com/getpaseo/paseo/commit/fc8b0777e4ed1c1230f8e310fc3df63efa3456ad)
declares client 0.23.0. The exact public reference
`public-docs/reference/sdk.md` SHA-256 is
64fe7e7e7b555ddf9af0005ddb9765660d88c7070bd886a8b9e7e4ed563df6c2.
Also see [provider events](https://paseo.sh/docs/sdk/providers-and-events).

Published npm artifacts were downloaded for declaration/schema inspection,
not executed or included in Hub:

- `@getpaseo/client@0.23.0` integrity
  `sha512-AgLFtcCkqU1AZRHD8cabT2CZ+ZnfpAbAKhjFnB2m55RCUaL7hrY8Kf9UNxYw5g1SHnIidUnXWaZW9+LJ9Fi2JA==`.
- `@getpaseo/protocol@0.23.0` integrity
  `sha512-pQWbszQ699REYZFAnYdDVfh2Inm+o3pC5CH6gR0szoIgvhsnCLIDWkfVw0jh12tUOewJ5Gkn+zwYsyns86S62g==`.

The client declaration exposes caller-generated `agentId`,
`clientMessageId`, `idempotencyKey`, `outputSchema`, and the exact
`WaitForFinishResult` status/final/message contract. The protocol declaration
exposes timeline epoch, cursor/gap/reset/rewind flags, sequence intervals,
client-message and turn IDs, and latest settlement ID. This profile uses
only a strict supported subset; absent capabilities require review rather
than guessing a reply.

## Activation boundary

The handler accepts the normal connector-checkin JSON envelope on stdin.
It is disabled unless explicitly configured:

```
node src/adapters/paseo-sdk.js \
  --allow-daemon --allow-submit \
  --daemon-url ws://127.0.0.1:6767/ws \
  --server-id VERIFIED_LOCAL_SERVER_ID \
  --workspace-root /private/dedicated-root \
  --model EXACT_CODEX_MODEL_ID \
  --auth-file /private/daemon-password \
  --jobs /private/paseo-jobs.sqlite --connection my-hub
```

This is a configuration example, not an instruction to enable a live task.
Install the trusted, pinned public SDK separately only when approved. The
handler dynamically loads `@getpaseo/client` at exactly 0.23.0 and will
not install it. Real execution requires a separately authorized daemon,
provider account, budget and isolated container/OS identity, with no
unrelated mounts, credentials, plugins, MCP servers, saved sessions or
ambient daemon-level options. Paseo tool policy only answers permission
requests a provider surfaces; it is not a host sandbox or spending limit.
Pass no existing project path. The root must be canonical, owner-private
(0700), local to the same machine; each new job makes a separate private
directory retained for reconciliation. No session deletion, forced cancel,
auto-archive, permission approval, relay, schedules or background watcher.

The only endpoint accepted is an exact literal loopback WebSocket path,
with explicit port and no URL credential/query/fragment. The independently
provided server ID is rechecked using the daemon host directory before
every operation. This requires host-directory support. The private
password is only passed to SDK memory, not in URLs, argv or Hub replies.
The daemon's catalog must have exactly the requested Codex model and the
resolved options must match the restrictive non-network, read-only,
never-approve policy. A preflight cannot prove the actual provider runtime
honors that policy; future real acceptance must independently verify it.

The private job journal durably records generated IDs and the prompt digest
before creation; response loss is an unknown outcome, **never a blind
resubmit**. Known agent IDs are read on subsequent explicit check-ins, even
with submission disabled. Pending work is not ACKed, and deferred messages
do not block other rooms. A 30-minute deadline bounds eligibility; an
external daemon may retain its agent after timeout, so reconciliation is
manual.

A successful reply requires a settled idle, no active/queued/background
work, no pending permissions, matching host/agent/model/cwd/options/label,
consistent snapshots, an untruncated non-rewound, gap-free bounded
projected timeline with one matching original client message and digest,
one assistant message in the original settled turn, and the SDK's final
message agreeing with that timeline. Only exact correlated JSON reply text
is returned; thinking text, tools, foreign turns, unsupported events,
ambiguous state, credential echoes, partial or wrong results do not ACK.
The SDK client is closed on all exits; closing it does not stop agents.

## Verification

`node --test test/paseo-sdk-adapter.test.js test/cloud-checkin-e2e.test.js`

Synthetic public SDK shape only: real local Hub → scoped key → check-in
subprocess → fake SDK → reply/ACK after durable restart, with negative
cases for permission, queued/background/partial state, incorrect host or
model/config, tool/foreign/rewound/missing timeline, malformed correlation,
loss and deadline. No actual Paseo daemon, installed SDK runtime, provider
CLI/model/account, credentials or native wake invoked.
