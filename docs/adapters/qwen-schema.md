# Qwen Code v0.34.0 strict one-shot schema (synthetic only)

Pinned tag `v0.34.0`, commit
`ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d`.
This adds a separate local CLI adapter, not ACP, MCP registration alone,
or persistent stream-json input. No actual Qwen executable, account, model,
credential, provider request, deployment or schedule was run.

## Source and contract

- [Structured output docs](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/docs/users/features/structured-output.md)
  blob `45e5330aba20a1d722c3cb56c20ae5936590cfbd`:
  single-shot validated terminal tool; a result emitted before interruption
  does not prove successful process termination.
- [Runner](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/packages/cli/src/nonInteractiveCli.ts)
  blob `b1b0a90beda8e9579b06c71385583f02c6fec09c`:
  on executed schema-tool success captures args and emits structuredResult
  with terminalReason completed only on non-error structured terminal path.
  Ordinary success or absent provider finish reason is insufficient.
- [Runner init metadata](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/packages/cli/src/nonInteractive/nonInteractiveHelpers.ts)
  blob `3e4554b9c79949f30a93a4f1d4b758d8efc46aa6`:
  emits actual `system/init`, session ID, cwd, registry names, MCP servers,
  model, permission mode and CLI version. [JSON envelope](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/packages/cli/src/nonInteractive/io/BaseJsonOutputAdapter.ts)
  blob `418ce141c4bae0fb800ae51ae9a738f99ed3c977`:
  same-session assistant tool_use, user tool_result, typed final result and
  exact JSON-stringified structured_result.
- [Tool registry creation](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/packages/core/src/config/config.ts)
  blob `5f7668a788a77da0f26c4dcf67f6375dcfaede38`:
  bare mode does NOT mean tool-free. It registers read_file, edit,
  notebook_edit, run_shell_command, goal worker tools, synthetic output and
  conditionally exec. Goal tools are get_goal, update_goal, conditional
  propose_goal. Bare mode chooses direct rather than code mode.
- [Argv merging](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/packages/serve/src/support/config/config.ts)
  blob `4b6fd9152485ea77bb2eecdfbcae954122dc4359`:
  settings allow/deny/core lists are suppressed in bare mode, but
  argv.excludeTools is merged to deny. Its [registration gate](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/packages/core/src/permissions/permission-manager.ts)
  blob `263330ce1c32905d91a8cc6a97dad56c553cf9a5`:
  whole-tool deny wins and disables registration. Do not rely on
  a core-tools allowlist in bare mode. The [argv parser](https://github.com/QwenLM/qwen-code/blob/ac7a7aeb3d9dde2ff0873951d12c327bd5a7d14d/packages/cli/src/config/parse-arguments.ts)
  blob `904b5c41d5c067df4ec74b6fec9968b273ba7331` splits comma-separated
  exclusions. These source paths and blob SHA-1s were verified against
  the pinned public Git tree.

## Narrow execution profile

The operator must explicitly supply a private OpenAI credential file, exact
`gpt-...` model name and <=120s wall budget. The handler fixes OpenAI auth and
official base URL, makes clean temporary home/runtime/cwd, filters inherited
environment, rejects machine-level Qwen policy rather than bypassing it,
checks exact version without a credential and does not pass the Hub key.
Bare mode, default approval, no telemetry/chat recording, zero non-schema
tool calls, one turn, explicit exclusions of every non-schema bare branch
tool, and fresh caller session UUID + separately generated schema nonce.
No MCP inputs, session resumption, real approval or arbitrary local tools.
The pinned runner's beforeToolLaunch callback ticks the non-schema tool
budget before launch, so the zero budget independently rejects those calls.

The JSON parser demands one exact initial registry (`structured_output` only,
no MCP servers), expected session/model/version/cwd/default approval,
one schema tool use and same-call successful tool result, one clean final
success/completed result with exactly the two locally validated fields and
matching serialized output, and exit 0. Unknown events, model fallback,
extra/missing/foreign results, unapproved tools, refuse/blocked/plain text,
signal/nonzero exits, nonce/key echo, timeout or oversized output fail closed.
The observed init inventory is a post-run accepted-result check, not a
pre-execution OS security boundary. Static source review and the fake child
verify the intended configuration; the actual binary registry and provider
behavior remain **unexecuted**. Before future live use, require independent
operator approval, pinned binary and separate dedicated environment and spend
controls, and a real offline/mock-provider inventory acceptance test.
A wall-time/tool/turn bound is not a hard cost cap or filesystem sandbox.

Future handler arguments (not a request to execute):

```
node src/adapters/qwen-schema.js --allow-provider \
  --provider-key-file PRIVATE_FILE --model gpt-EXACT_MODEL \
  --max-wall-seconds 60
```

## Local evidence

Actual Hub/connector/check-in/adapter subprocesses with an original fake
Qwen child on an isolated PATH. One valid reply commits once and ACKs the
original sequence; restart is empty; a success-shaped payload followed by
SIGTERM leaves the next addressed work pending. Focused tests exercise
version, system-policy and credential boundaries, inventory and model
mismatch, refusal exit 0, absent final structure, wrong correlation, extra
results, wrong tool/result, signal and nonzero exit, timeout and output size.
No actual Qwen or provider result credited. The matrix can record only a
named synthetic contract upgrade after independent review and passing CI.
