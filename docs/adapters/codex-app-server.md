# Codex app-server fresh-thread stdio fixture

This is a distinct protocol from the [noninteractive `codex exec --json` adapter](codex-cli.md). It targets the official [app-server message contract](https://learn.chatgpt.com/docs/app-server#message-schema) for a freshly launched stdio process, not a GUI/IDE daemon, remote socket, existing thread, or actual native wake. No real app-server session or model is started in this test gate.

## Version evidence and scope

The installed CLI reports `codex-cli 0.172.0-alpha.2`. `codex app-server generate-json-schema --out <dir>` was executed with a temporary empty HOME and CODEX_HOME solely to obtain the exact-version public schema; no app-server conversation or model call was made. Relevant generated schema SHA-256 values:

| Schema | SHA-256 |
|---|---|
| v1/InitializeParams | `c608ff6bdd94e661423dca9b44cd1dcea7eac610f74e1310284c61eab64280bc` |
| v2/ThreadStartParams | `e9c6d3cc18d049bfbc0249add3808fb8e5a27e1a0b5a423767aafbc3859a9428` |
| v2/ThreadStartResponse | `c5eadc366fe2a37f77a2a67f9d79d16035f8c661549eb296d4825fddccaddf49` |
| v2/TurnStartParams | `7306e8a95152f1071b0fb8bcc22da20a798ae34c1c57b6d26dfafc2c2b47ee9e` |
| v2/ItemCompletedNotification | `014920e27bd4b0d96bb63b1341251fd90b8f1708d865b3894fe3dfd6f0a83385` |
| v2/TurnCompletedNotification | `2396e8b74110357fc1186f4d8299e0104ecc88cd9819f47dd3fd094ee5b25f2e` |

Only the original narrow implementation and original fixtures are included, not a copy of generated vendor schemas. Before any future owner-approved real run use the tested exact version, a separate approved private canonical absolute mode-0700 CODEX_HOME, a permitted model, explicit cost/content permissions and `--allow-provider`. The handler spawns only `codex app-server --listen stdio://` with the explicit empty MCP config override, isolated HOME and empty temporary workspace; it does not pass Hub credentials or inherited environment secrets. The actual CODEX_HOME's config, provider credentials, and restrictions remain the user's responsibility. No tool-disabled sandbox guarantee is implied by a prompt or override.

## Protocol gate

- Bounded UTF-8 newline JSON-RPC packets **without** a `jsonrpc` member. `initialize`, `initialized`, then `thread/start` with ephemeral/read-only/never-approve policy, explicit model, and an empty cwd. Validate the exact returned thread version, fresh identity, model and policy before `turn/start`. Never bind to an existing thread. Turn input is message data, not shell argv. The turn requests an exact JSON output shape, no reasoning summary, read-only/non-network sandbox, and no approvals.
- Match both thread and turn IDs; buffer a bounded number of early notifications for the chosen thread until the turn ID is known. No completed item is itself a successful turn. Reject unexpected tool/item activity and all server-to-client requests; never approve. Ignore reasoning as a reply source. Progress/partial answer is not final; phase absent/unknown, multiple final candidates, terminal mismatch, failed/interrupted turn, or malformed final JSON fail closed. Require a matching successful terminal notification plus exactly one explicit `final_answer`; cross-check a full terminal snapshot or use the explicitly `notLoaded` event view. Never infer finality from commentary or a delta.
- Confirm clean subprocess exit, parse remaining frames, reject late same-write requests/duplicate terminal items, and bound termination on timeout. Only then return a reply decision. The Hub check-in layer persists the decision before sending and uses the original sequence/idempotency key for ACK. A process failure never ACKs the original message. The profile does not guarantee that model work cannot repeat if the process dies before durable decision, and does not install a background listener.

## Local verification

`node --test test/codex-app-server.test.js test/provider-checkin-e2e.test.js` uses an original fake binary with the pinned packet shapes, tests matching and foreign IDs, progress/partial/unknown phases, failures, interruptions, ambiguous terminal snapshots, wrong protocol version/policy, request denial including a late request in the same stdout write, and bounded timeout. An actual local Hub and scoped check-in subprocess launches the named handler with a fake-only PATH; reply and ACK reach the original message once, and a failed turn stays pending. No vendor-authenticated thread, model, account, actual app-server transport or wake is tested; the only native binary invocation was version/help/schema generation.
