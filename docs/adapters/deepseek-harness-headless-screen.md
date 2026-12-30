# DeepSeek Harness 0.4.0-rc.2 — source and terminal-contract screen

**Research only; no named adapter, actual provider, or wake credit.** DeepSeek
Harness is a runtime distinct from the DeepSeek app/API and from an ordinary
ACP client. We examined a specific public release and constructed a small
original local test of candidate terminal evidence. No vendor binary,
dependency installation, provider request, account, or actual Hub ACK.

## Reproducible pinned contract

- [Source tag dsh-v0.4.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/tree/29eacede0b60be1d4943f53ab40854d55a207ffd)
  at commit `29eacede0b60be1d4943f53ab40854d55a207ffd`.
  The [npm launcher package](https://registry.npmjs.org/@deepseek-ai%2fdsh/0.4.0-rc.2)
  tarball was fetched as static data, SHA-1
  `cba542cd39ccc41c36def240825557eb2bed5e31`, SHA-256
  `133eac8e5a8d5b85da6c9d8f1c1197d0d6390f3837a6c80b3d9fc2ed28e66c07`,
  registry SHA-512 SRI
  `sha512-n5YMXGD3N7V6EtogLmrHo7zGZvLMU6NbLnDn5yFBEaZAyGocSGbWIiLa/Yr0mksP9BAbniGJtEMszHIwIQPNyg==`.
  Package name/version and launcher verified without importing or installing.
  The launcher has 95 direct dependencies; pinning it alone is not proof of
  a reproducible executable dependency graph. Registry metadata for the
  same-version headless, native registry, and DeepSeek Messages adapter was
  inspected, not executed. Do not assume current master is this release.
- [ACP codec](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/acp/acp/src/codec.ts#L14-L34)
  collapses blocked/aborted outcomes into `end_turn`.
  [Prompt settlement](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/acp/acp/src/session.ts#L506-L526)
  separately rejects explicit errors and reports client cancellation; the
  codec alone does not prove those errors actually return a successful ACP
  response. Do not use a generic ACP end-turn receipt for this profile.
- The [headless runner](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/bundle/headless/src/index.ts#L420-L428)
  flushes the Session, emits a final reason and reply, and sets exit 0 only
  for a completed turn. Its [projection](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/bundle/headless/src/json-stream.ts#L260-L327)
  exposes session/cwd, turn/step boundaries, committed text/thinking and
  tool activity. It is a bounded projection, not a lossless log: rejected
  attempts are not individually projected. Reject truncated and extra
  records and compare the committed answer with final, not just final text.
  The [summarizer](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/bundle/headless/src/index.ts#L90-L103)
  resets the reason, not the previous nonempty text, at a new turn. A
  later empty completed turn can therefore retain prior answer text.
  Require exactly one turn/step and one answer with the expected nonce.
- [DeepSeek Messages translation](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/llm/llm-deepseek/src/translate.ts#L113-L119)
  separates ordinary stop, tool use and max tokens, and [terminal decode](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/llm/llm-deepseek/src/translate.ts#L172-L196)
  rejects refusal, missing terminal/unfinished blocks and premature stream
  close. [Core agent loop](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/core/agent-loop/src/agent.ts#L567-L601)
  preserves max-token termination; tool-concluded work can also be marked
  completed. Even a completed reason is not alone sufficient.

## Profile and isolation blockers

The pinned release's [headless patch](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/bundle/headless/cordis.patch.yml)
inherits the base native registry (PTC disabled at
[base rows](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/bundle/base/cordis.patch.yml#L553-L562)).
Current master documentation describes PTC as the default; do not transfer
that assumption to rc.2. The [native registry](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/packages/core/tool-registry-native/src/index.ts#L14-L44)
can explicitly allow an empty list for both lookup and enumeration; omitting
the list is unrestricted. Conversely a PTC root always exposes its program
entry even with no bindings.

A future restricted profile could request native allow=[] and PTC disabled,
fresh private DSH_HOME/HOME/workspace, exact model route, read-only preset
and no approvals, disable auxiliary model title generation, telemetry,
plugins, scheduling, goal/subagent/autonomous activity and ambient account
sources. Neither a prompt nor a permission preset proves a zero-tool model
request. The launcher supports a composed-config dump, not proof of the
actual mounted root or provider payload. The default base includes shell,
filesystem and auxiliary-title model components; the headless projection
omits the effective tool inventory, provider/model identity and original
input binding. A fresh session, terminal nonce, and absence of visible tool
calls are necessary but insufficient. The separate SDK-minimal preset also
isn't automatically safe (it uses a full-access sandbox and some tools).
None of these profiles was executed or configured by this work.

Next gate: separately authorize an isolated, pinned installation and real
runtime observation against a loopback-only fake **Messages** API with
inert credentials. Verify exact composed and mounted profile, no ambient
settings, zero advertised tools, one model request, no auxiliary/title
requests, no other network/worker activity, and same-answer normal versus
max_tokens/refusal/missing stop. Compare actual durable Session events to
projection; only then implement the Hub handler and prove original-sequence
reply/ACK pending on all failure cases. No public deployment is necessary.

## Original local shape screen

`node --test test/manual/deepseek-harness-contract-screen.js`

This test does not launch DSH and uses invented events drawn from documented
shapes, with no model or Hub credentials. It screens a single-turn
candidate's bounded, complete, nonce-correlated NDJSON; rejects identical
text under non-completed reason, contradiction, extra turns, extra/foreign
or truncated records, tool activity, malformed input and nonzero exit.
The fixture is intentionally smaller than the projected protocol: it also rejects optional step usage and reasoning records even though legitimate runs may include them. Before implementing a handler, capture and validate the actual record and usage shapes. A passing result is called `synthetic_candidate`; it is **not** real
provider settlement, a runnable adapter, or a Hub reply/ACK.
