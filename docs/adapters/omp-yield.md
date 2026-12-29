# Oh My Pi (OMP) 19.8.16: strict yield profile

A fresh, isolated headless reply-only profile, distinct from Pi's JSON
event adapter and from OMP's interactive companion/RPC/ACP modes.

The official public source examined was
[83588ff44170f7d425c20e3d09a708fb8ee18a76](https://github.com/can1357/oh-my-pi/commit/83588ff44170f7d425c20e3d09a708fb8ee18a76),
whose coding-agent package declares **19.8.16**. Public interface sources:

- [CLI reference](https://github.com/can1357/oh-my-pi/blob/83588ff44170f7d425c20e3d09a708fb8ee18a76/docs/cli-reference.md):
  SHA-256 161bf495ea3d2b4a714ff86228e8172f53b3ad9033f0ea99ab22bed89b6efc96.
- [Settings](https://github.com/can1357/oh-my-pi/blob/83588ff44170f7d425c20e3d09a708fb8ee18a76/docs/settings.md):
  SHA-256 8357ff9a904c7392a713901887103db86a5a03b6e8fcd8da5f09fe02dd84294e.
- [Print mode](https://github.com/can1357/oh-my-pi/blob/83588ff44170f7d425c20e3d09a708fb8ee18a76/packages/coding-agent/src/modes/print-mode.ts):
  SHA-256 c8a59473ebd9e2866a2cbd4c093da1381fc2f442d504210c8a1a238b31e925a9.
- [CLI version output](https://github.com/can1357/oh-my-pi/blob/83588ff44170f7d425c20e3d09a708fb8ee18a76/packages/utils/src/cli.ts)
  uses `omp/<version>`.

OMP's own strict `--output-schema` is the distinctive result boundary.
Headless text mode prints the schema-validated result from its terminal
`yield` call; stdout is trustworthy as a result only on exit 0. Exit 1
can still print a valid-looking result after a failed persistence operation
or stop, 2 is usage/schema error, 3 cost gate, and 4 no valid current yield
(including superseded results or unsettled work). All nonzero exits fail
our check-in, even if stdout parses. This is not Pi's agent_settled stream
or a claim of successful OMP RPC/ACP integration.

## Activation boundary

The handler accepts the normal Hub check-in envelope on stdin. A future
operator must approve the actual runtime, credentials, model and budget:

```
node src/adapters/omp-yield.js --allow-provider \
 --provider-key-file /private/provider.key \
 --model openai/EXACT_MODEL_ID --max-cost-usd 0.1
```

Only the explicitly named OpenAI key profile is implemented; provider-qualified
IDs are exact according to the pinned CLI reference. The private key is
passed only in the child environment, never argv. The version probe
has no key or prompt, and only the exact version is accepted. No other
ambient application credentials or profile environment variables are
passed. Each run uses fresh private HOME/agent directory, an empty
launcher cwd and an empty target cwd (untrusted project). No session,
extension, context, skill, LSP or PTY discovery; no titles. `--no-tools`
leaves only the vendor's required schema yield tool. The explicit config
pins the model scope, disables retries/model fallback, promotion,
compaction and auto-resume, and requires async print wake to remain on.
The user message is delivered by stdin (not shell or CLI argument).
The strict schema requires one nonempty reply and that invocation's random
correlation; our parser independently checks both, rejects mixed/multiple
JSON, foreign/empty results, key/correlation echo, output size overflow
and nonzero child termination.

The explicit `--max-cost` gate stops additional requests but an in-flight
request can exceed it. `--max-time` plus an outer process timeout bounds
waiting. These are application-level controls, not a hard spend ceiling
or OS sandbox. Use a separately authorized isolated runtime with no other
mounted resources. No actual provider install or execution is done by
this project.

## Verification

`node --test test/omp-yield-adapter.test.js test/provider-checkin-e2e.test.js`

The version and strict output contracts are exercised by an original
synthetic OMP executable. Actual local Hub → scoped key → check-in
subprocess → handler → fake OMP child → original-sequence reply/ACK,
including failure left unacked. No actual OMP binary, provider model,
account, native session, wake or external deployment tested.
