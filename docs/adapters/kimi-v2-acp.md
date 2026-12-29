# Standalone Kimi Code 2.10.2 — ACP v1 + wire 1.5 terminal proof

This is the newer standalone `@moonshot-ai/kimi-code` CLI, neither the
legacy Python `kimi-cli` Wire/SDK nor a desktop release. No compatibility
claim across those separate products.

## Exact published contract and negative evidence

- [Tagged CLI source](https://github.com/MoonshotAI/kimi-code/tree/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed),
  npm package 2.10.2, source commit
  `817e5b32b960ccadee1bf0bbd5aea499bd9f4fed`; official registry tarball
  SHA-1 `04d0f0c5f6ea449fda2a0fa665380f841952ab58`,
  SHA-512 SRI
  `sha512-OWtJT5dMPNSmQCFxNQhnKPExOuODQ+onWb1o8WVbELK8rNCh/RhIotyr3EiFTVc065seulUAlpCoXqxviQ6PpA==`.
  Verified actual package and version against registry metadata.
- [Agent definitions and enforced tool allowlist](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/docs/en/customization/agents.md):
  name agent with override true in isolated home, explicit tools: [] and
  subagents: []; no MCP. [Config file](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/docs/en/configuration/config-files.md)
  supports explicit provider/model, api_key_env, telemetry and loop limits.
- [ACP command](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/apps/kimi-code/src/cli/sub/acp.ts)
  uses ACP stdio, accepts homeDir configuration. [ACP outcome mapper](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/packages/acp-server/src/events-map.ts#L56-L74)
  maps generic completed to end_turn; [driver](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/packages/acp-server/src/session.ts#L535-L546)
  may even return end_turn when a launch resolves undefined.
- [Print runner](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/apps/kimi-code/src/cli/v2/run-v2-print.ts#L652-L704)
  waits generic completed and writes no distinct terminal provider reason.
  The exact extracted CLI with an offline loopback OpenAI SSE mock was
  measured: both stop and length with identical nonce-shaped text exit 0,
  and in ACP both report end_turn. Content filter and missing finish fail.
  **Do not ACK based on CLI exit or ACP stopReason alone.**
- [Wire record metadata](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/packages/agent-core-v2/src/wire/record.ts),
  [turn input correlation](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/packages/agent-core-v2/src/wire/turnInput.ts),
  and [turn projection](https://github.com/MoonshotAI/kimi-code/blob/817e5b32b960ccadee1bf0bbd5aea499bd9f4fed/packages/agent-core-v2/src/agent/loop/turnProjection.ts)
  describe the local persisted records. Actual isolated wire.jsonl v1.5
  exposes step.begin/content.part/step.end and provider-finish distinction:
  stop=end_turn, length=max_tokens, filtered=filtered, missing=error.
  The latter two have failed turn; length misleadingly has completed turn.

## Narrow implemented profile

Explicit operator opt-in, private OpenAI key file, exact GPT model, bounded
request/turn timeout; official endpoint fixed. Fresh private HOME, Kimi
data/work directories and explicit agent override, no resume, account,
MCP, or inherited external environment. Model prompt travels ACP stdin
rather than CLI argv. Key only in child env, not prompt or config value;
version probe without key. Explicit config disables telemetry and sets one
step/attempt. ACP negotiation exact version, selected model and default
permission; default-deny client capabilities, no login action.
No real provider use authorized by a passing local test. The timeout is per
request/turn (plus startup and teardown), not an exact whole-process deadline.
A future owner-approved check-in may invoke:

```sh
node src/adapters/kimi-v2-acp.js --allow-provider --provider-key-file PRIVATE_FILE \
  --model gpt-EXACT_MODEL --max-wall-seconds 60
```

After clean subprocess exit require exact same session reply, unique bounded
nonce JSON, fresh session wire directory (no traversal/symlink), version 1.5,
one main profile binding with empty tool/subagent list and exact cwd/model,
matching original prompt and prompt ID, empty llm.tools_snapshot, one step,
end_turn provider finish (not max_tokens), identical visible assistant text,
completed turn + matching completed prompt, no unexpected journal record,
tool call, permission request, foreign update or continuation. Only then
return reply for Hub's durable original-message ACK. Any uncertainty fails
closed. Journals are local debug data in the private temporary home; not
exported, read only from the fresh session, deleted after use. No OS sandbox
or hard financial budget. Actual tool snapshot is a post-run guard; the
upstream agent tool policy is also execution-checked. Future live use requires
dedicated isolated runner and explicit new operator approval.

## Local evidence

- Actual pinned CLI, no installed provider/account, loopback fake only:
  all 4 cases through the adapter accepted stop and rejected length,
  content_filter and missing despite exact output text. All four outgoing
  requests contained zero tools. Proxy configuration is not an OS boundary;
  no OS-wide egress trace claimed. No real model, credentials, deployment,
  scheduler, or wake. Reproducible optional manual test, not standard CI:

```sh
node test/manual/kimi-v2102-screen.js --tarball /path/to/kimi-code-2.10.2.tgz --offline-mock
```

This verifies exact registry SRI before extracting to a temporary directory,
runs only the bundled CLI with synthetic local endpoint and inert key, and
reports redacted case receipts. Use a network-isolated test environment.

- Standard fixture tests use fake Kimi ACP/1.5 journal with real local
  Hub/check-in subprocess, including max_tokens despite end_turn, missing,
  wrong, foreign or malformed proof, unauthorized tool/permission and
  nonzero exit. Valid reply commits original sequence once; restart empty;
  length leaves original delivery pending. Counts as named synthetic only
  after independent review and merge, not real provider acceptance.
