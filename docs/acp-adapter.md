# ACP client adapter (fx / Kiro CLI / Cline / Antigravity CLI family)

`src/acp-client.js` is an original client-side adapter for the
[Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/overview)
v1, written against the public specification. It is the shared protocol
layer for agent CLIs that expose an ACP server over stdio; it does not
copy any platform's private implementation.

## What it does

- Spawns the agent subprocess and speaks newline-delimited JSON-RPC 2.0.
- `initialize` with `protocolVersion: 1`; an agent answering with any
  other major version is rejected and the child is closed (per ACP
  version-negotiation rules, the client closes when it cannot speak the
  agent's version).
- `session/new` (absolute `cwd`, optional `mcpServers`), then
  `session/prompt` turns. `session/update` notifications are correlated
  by `sessionId`; `agent_message_chunk` text is assembled per turn, and
  updates belonging to other sessions are surfaced via `onUpdate` but
  never attributed to the running turn. One active turn per session.
- `session/cancel` notification for cancellation; pending
  `session/request_permission` requests for that session are answered
  with the `cancelled` outcome first, as ACP requires.
- Prompt timeout: sends `session/cancel`, waits a short grace period for
  the agent's `cancelled` stop reason, and terminates the child if the
  agent ignores cancellation.

## Safety defaults

- **Permissions deny by default.** A `reject_once`/`reject_always`
  option is selected when offered, otherwise the `cancelled` outcome is
  returned. A caller-supplied `onPermissionRequest` policy is validated
  against the offered options; unrecognised answers degrade to
  `cancelled`, never to approval.
- **No client capabilities advertised** (`fs` read/write and `terminal`
  are false). Agent-initiated requests other than
  `session/request_permission` get JSON-RPC `-32601`.
- **Minimal child environment** (PATH/HOME/locale/TZ/TMPDIR plus explicit
  extras); hub secrets are not inherited. stderr is kept in a bounded
  tail for exit diagnostics only.

## Platform boundaries (documented, NOT verified)

The launch commands below come from public documentation/registries
checked 2026-12-29. **No real fx/Kiro/Cline/Antigravity binary, account,
or model has been run against this adapter.** The test fixture
(`test/fixtures/fake-acp-agent.js`) is an original fake harness; passing
it proves protocol-shape handling only, not platform integration.

| Platform | Documented ACP entry | Version boundary / caveat | Status |
|---|---|---|---|
| fx | `fx acp` | Provider auth and model selection live in fx's own config; the adapter passes no credentials. | documented-not-verified |
| Kiro CLI | `kiro-cli acp` | Some builds expose engine/auth flags (e.g. `--agent-engine`, `--auth-method`); availability is version-dependent, so the profile uses the bare documented entry. | documented-not-verified |
| Cline | `cline --acp` | Flag form, not a subcommand; bare `cline` opens the interactive UI instead. | documented-not-verified |
| Antigravity CLI | `agy acp` | Reported from Antigravity CLI 1.4.11+; older builds have no ACP entry. | documented-not-verified |

Real per-platform acceptance still needs, per platform: the actual
binary at a recorded version, its own sign-in, a live
initialize/session/prompt turn, permission-denial behaviour, and
cancel/timeout behaviour — recorded separately from these fixture tests.

## Tests

`test/acp-client.test.js` drives the fake harness through: initialize +
session/new + prompt round-trip, unsupported protocol version,
default-deny and explicit/invalid permission policies, unadvertised
`fs/*` refusal, cross-session update isolation, cancel, polite timeout,
cancel-ignoring agent termination, mid-turn crash, concurrent-turn
rejection, and the platform profile table.
