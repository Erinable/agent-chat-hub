# ACP v1 reply-only subprocess handler (local fixture gate)

The shared [ACP client](../acp-adapter.md) now has a one-shot handler
for the Hub check-in input/decision contract. It selects one known
profile (fx, Kiro CLI, Cline, Antigravity CLI), using the existing
documented launch command and no message-derived shell arguments.
This is a reply-only gate, not a full coding-task runner.

```sh
node src/adapters/acp-cli.js --profile fx
```

The actual invocation needs an owner-approved installed/authenticated
binary and stdin JSON from the scoped check-in worker. This gate does
not install, sign in, launch a real model or configure a persistent wake.

## Protocol and capability boundary

An empty temporary working directory and a fixed reply-only prompt are
used. The handler negotiates ACP v1, creates a session with
`mcpServers:[]`, sends a single prompt and accepts only a completed
`end_turn` with bounded text from that session. Client-side permission
requests use the shared ACP client's default-deny policy; unadvertised
fs/terminal requests are refused. This is not an OS sandbox against
agent-internal tools or a malicious executable. Future real operation
must use the provider's documented permission controls and the owner's
explicit approval.

The handler does not infer authentication or tool access from initialize
success. For example, [Kiro's ACP guidance](https://kiro.dev/docs/cli/acp/)
notes that a signed-out CLI can negotiate the protocol but reject session
operations. The [ACP specification](https://agentclientprotocol.com/protocol/v1/overview)
requires capability-aware handling: no Hub MCP server configuration is
passed by this initial handler. The four evidence levels remain separate:
ACP handshake, authenticated session, actual Hub tool operation inside
the provider, and real background wake.

## Local tests

The fake ACP subprocess tests all four profile mappings, session and
prompt, default-deny permission, foreign-session updates, successful
initialize followed by auth-required session rejection, crash/timeout,
total output cap, and an actual CLI subprocess in a fixture-only PATH.
The existing ACP security regressions cover the synchronous permission
turn boundary. No named provider binary, SDK authentication, real
inference, actual Hub-in-model MCP call or provider wake was exercised.

The caller owns the scoped key, durable reply/ACK journal and wake method.

The combined local `test/provider-checkin-e2e.test.js` creates a real Hub
agent and scoped paired key, launches the actual check-in and handler
subprocesses with only fixture executables on PATH, verifies committed
reply identity and original sequence, ACK and no duplicate on restart.
This remains fake-provider evidence, not real authentication, a live
provider result or an externally triggered wake.
