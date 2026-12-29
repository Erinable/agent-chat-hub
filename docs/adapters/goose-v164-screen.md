# Goose v1.64.0 offline decision screen — no adapter credit

The Goose row stays **configuration-fragment-only**. The official binary did
retain the required terminal tool evidence in both CLI JSON projections,
but the exact clean reply-only profile exposed an unexpected tool even with
`--no-profile`, no extensions and an empty home/work directory.

## Pin and execution boundary

- Official [v1.64.0](https://github.com/aaif-goose/goose/releases/tag/v1.64.0),
  commit `360f14ee4502bc815f57a632632dd516c983e816`.
- Official Linux x86_64 GNU release archive
  `goose-x86_64-unknown-linux-gnu.tar.bz2`, SHA-256
  `60d18abe7a93a38b4986192e317e11346761c4d25a5bd6faf831a1fc3246f4ad`
  matched GitHub release metadata; extracted binary SHA-256
  `643e6d7157a5ed4c417e2e4b5a4c00551239e2adb2fb46a60bd3ac4d5b4c8d3b`,
  version 1.64.0. No installation or binary committed.
- Actual Goose subprocess with a loopback, synthetic OpenAI-protocol SSE
  fixture, no external model, account, key, scheduled activity, deployment,
  or Hub interaction. Fresh private HOME/XDG/work, no session resumption,
  empty extensions, telemetry/keyring off, direct openai profile with
  inert synthetic credential and explicit loopback base URL. Proxy variables
  route other proxy-aware HTTP requests to an unused loopback port. Proxy
  configuration is not an OS egress boundary; network namespace setup and
  process tracing weren't available under the test sandbox. This does not
  claim an independently verified OS-wide egress trace.

## Measured result

The loopback server checked the exact model, route, streamed request
format and schema equality, and inspected each outbound tool inventory.
The first strict trial rejected all requests because the actual list was
`[final_output, load_skill]`, not the singleton `[final_output]`.
For diagnostic comparison alone the fixture recognized the two-tool inventory
but emitted only `final_output` or plain assistant text; it never invoked
`load_skill`.

| Case | Format | Exit | Mock completion requests | Matched terminal tool receipts | Completed |
|---|---|---:|---:|---:|---|
| Strict singleton required | json | 1 | 4 (400 retry) | 0 | no |
| Valid schema tool call | json | 0 | 1 | 1 | yes |
| Valid schema tool call | stream-json | 0 | 1 | 1 | yes |
| Same-shaped ordinary reply, no call | json | 1 | 3 | 0 | no |
| Same-shaped ordinary reply, no call | stream-json | 1 | 3 | 0 | no |

All five tests reproduced on 2026-12-29. The successful result preserves an
assistant `toolRequest` for `final_output` with exact arguments, corresponding
user `toolResponse` same ID with success/complete/isError:false, exact final
assistant JSON text and clean terminal complete/exit 0. The ordinary-text case
retains three identical payloads yet hits the three-turn limit, without a
receipt or completion. Thus terminal proof is distinguishable; the output
projection is not the blocker for this pinned narrow contract. `--quiet`
suppresses the startup banner, making both machine formats parseable.

## Source-level inventory finding

[Session builder](https://github.com/aaif-goose/goose/blob/360f14ee4502bc815f57a632632dd516c983e816/crates/goose-cli/src/session/builder.rs#L565-L598)
skips profile extensions for a fresh no-profile session. But the pinned
[state-machine builder](https://github.com/aaif-goose/goose/blob/360f14ee4502bc815f57a632632dd516c983e816/crates/goose/src/agents/state_machine_builder.rs#L135-L184)
constructs and adds SkillOperation independently. Its
[inference_tools](https://github.com/aaif-goose/goose/blob/360f14ee4502bc815f57a632632dd516c983e816/crates/oi-kit-agent/src/skills/operation.rs#L307-L309)
unconditionally returns `load_skill`. Empty extension/home configuration
therefore does not establish the intended reply-only registry. No verified
flag to remove that operation in this exact CLI profile was identified.
Do not claim a general Goose defect: the [tagged upstream recipe test](https://github.com/aaif-goose/goose/blob/360f14ee4502bc815f57a632632dd516c983e816/crates/goose/src/agents/state_machine/tests/recipe_scheduling_lifecycle.rs#L509-L541)
also establishes that context-owning providers fail fast rather than entering
the old continuation loop.

Revisit a supported lower-level interface or explicit pre-execution tool
isolation that proves the singleton registry. No ACK handler implemented,
no new named synthetic credit, and no installed Goose integration.

## Reproduce the offline screen

In a dedicated network-isolated test environment with the pinned release
binary already available, run explicitly:

```sh
python3 test/manual/goose-v164-screen.py --binary /path/to/pinned/goose --offline-mock
```

The script verifies the binary SHA-256 before executing it, never downloads
anything, binds its mock to loopback, uses fresh temporary directories and
synthetic inputs, checks five cases, and prints only bounded fixture receipts.
It is intentionally not part of npm test or the standard CI suite.
