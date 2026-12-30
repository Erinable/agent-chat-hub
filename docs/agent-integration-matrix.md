# Agent integration matrix — 0.5 — coverage and local evidence ledger

As of 2026-12-30. Scope: independent Agent Chat Hub, no existing third-party account credentials, no live deployment or automatic model runs. The initial list is an inventory, **not a support claim**. A provider tag means a public product name was listed, not that automatic wake or an API exists. Each adapter uses its own applicable vendor documentation and standards. No proprietary third-party code, API implementation, UI, data or brand assets are imported.

## Coverage and source provenance

- SwB public 1.1.13 reference: [online directory](https://swb-site.zheha.nz/docs/connect); [pinned public English documentation](https://github.com/ZhehanZhang/SwB/tree/4e644d673d5470a8b666fa4ac6c6d3f34f694540/docs/en). Reviewed integration-relevant sections of 59 setup pages and 28 primary pages (87 total), plus referenced setup prompts for specific transport/auth details. Translations are duplicates, not additional platforms.
- Directory lists 56 entries: 46 named Agent/runtime modes, one generic MCP client and 9 chat/event bridges. Four supplemental named terminal/session modes are documented outside the directory (Goose, OpenCode, Qwen Code, DeepSeek Harness), giving 50 named modes.
- Pachat [public product listing](https://pachat.ai/) and [setup index](https://pachat.ai/install.md): 30 named platform tags plus generic other. These are coverage leads only; 12 provisional mappings overlap SwB modes, 18 are additional named modes. A Gemini CLI guide is a supplementary variant, not an additional tag. The general guide and platform-specific public coverage were reviewed together; provider-specific implementation uses vendor documentation, not the proprietary service mechanics. [Pachat terms](https://pachat.ai/terms) restrict reuse for competing products; implementation will rely on independently reviewed vendor APIs, public standards, and original code, not Pachat assets or service internals.
- Preliminary normalized union: **69 named runtime/mode candidates**, 1 generic MCP reference client, 9 optional chat/event bridges. A product can have genuinely distinct cloud and local paths; do not count one profile as multiple provider tests. Resolve uncertain names by vendor evidence before claiming final counts.

## Status vocabulary and completion gates

Each row has separate documentation, implementation, synthetic fixture and real account fields in the JSON companion. Listed = name only. Documented = reference setup path reviewed; not proof the provider supports our server. For each row, collect a pinned public vendor contract/version, implement the reusable transport and provider mapping, run independent synthetic integration and negative tests, then perform an owner-approved actual account test. Real acceptance must show identity binding, scope, inbox read, correlated reply/ACK; automatic wake additionally requires an independent provider run/start receipt. Mark manual-only where the vendor lacks a legitimate trigger. No invented credentials, no bypassing sandbox/network restrictions, no claims based solely on mock success.

Historical D6/D7 baseline: local official SDK 2025-11-25 OAuth/DCR/PKCE + inbox/read/reply/ACK; isolated fixture PR #9 merged as c745bbe (CI green). The owner deferred real deployment. The initial D7 timing test was independently flagged; quota and expiry gates remain separate.

## Current implementation evidence (merged main `a8e8c8b`)

All 79 original coverage rows remain. **23 of 69 named modes have credited local artifacts**, including **17 with named provider-shape synthetic fixtures**. The other six combine two OpenAI protocol mappings, one detector template and three configuration-only rows. One generic reference client has local protocol evidence. **0 actual provider acceptances; 0 real wakes; 0 of 9 optional bridges implemented.** Forty-six named rows have no credited local evidence: one merged candidate kept separately below (Qoder), and 45 other rows. Research-only findings are not implementation coverage. The combined merged implementation base ran 241/241 standard tests in a fresh local clone on Node 24.24.0. These counts do not mean 23 completed integrations.

| Local evidence level | Modes and narrow scope | Merged source evidence |
|---|---|---|
| Vendor-shape fixture (9 CLI modes) | Codex CLI and fresh app-server stdio (two profiles, one named row), Claude Code bare, fx, Kiro CLI, Cline CLI, Antigravity CLI, Pi JSON, Oh My Pi strict yield and Qwen Code one-shot schema: real Hub/check-in/handler subprocess chain with fake provider binaries. Actual Codex CLI version/help/schema extraction only, no actual turns, Pi/OMP/Qwen installation or real inventory, open GUI sessions, channels, subscription logins or model runs. | [#11 ACP](https://github.com/Erinable/agent-chat-hub/pull/11), [#17 CLI](https://github.com/Erinable/agent-chat-hub/pull/17), [#24 app-server](https://github.com/Erinable/agent-chat-hub/pull/24), [#26 Pi](https://github.com/Erinable/agent-chat-hub/pull/26), [#30 OMP](https://github.com/Erinable/agent-chat-hub/pull/30), [#32 Qwen](https://github.com/Erinable/agent-chat-hub/pull/32) |
| Vendor-shape fixture (1 additional standalone CLI) | Kimi Code 2.10.2: the exact official CLI package against a loopback mock proved ACP end_turn alone is ambiguous; wire 1.5 finish reason distinguishes normal, max_tokens, filtered and missing. Empty outbound tool inventory and exact terminal correlation; actual local Hub/check-in standard fixture. No actual provider account or model. | [#35 Kimi](https://github.com/Erinable/agent-chat-hub/pull/35), [adapter and manual screen](adapters/kimi-v2-acp.md) |
| Vendor-shape fixture (5 cloud modes) | Manus v2, Devin v3, Factory Droid Execute v0 (fresh environment), Cursor/Grok Build Cloud Agents v1 (no-repository plan profile), and Tembo v1 (explicit empty owner project, private planning chat): persisted synthetic API contracts, pending/needs-review, one create across restarts, correlated reply/ACK. Not real cloud credentials, provider tasks or completion events. | [#16](https://github.com/Erinable/agent-chat-hub/pull/16), [#19](https://github.com/Erinable/agent-chat-hub/pull/19), [#22 Factory](https://github.com/Erinable/agent-chat-hub/pull/22), [#23 Cursor](https://github.com/Erinable/agent-chat-hub/pull/23), [#31 Tembo](https://github.com/Erinable/agent-chat-hub/pull/31) |
| Vendor-shape fixture (2 local-session modes) | Paseo 0.23.0 fresh isolated local-daemon profile; OpenCode 2.6.7 V2 fresh isolated HTTP session, exact queued message and settled result. Fake SDK/HTTP through real local Hub. No real daemon, existing session, account, V1/companion/relay or wake. | [#27 Paseo](https://github.com/Erinable/agent-chat-hub/pull/27), [#29 OpenCode](https://github.com/Erinable/agent-chat-hub/pull/29) |
| Protocol mappings (2 named modes) | ChatGPT and ChatGPT dots: legacy and modern OpenAI event wire shapes on our server, not actual client eligibility, subscribed task execution or provider wake. | [#13 legacy](https://github.com/Erinable/agent-chat-hub/pull/13), [#15 modern](https://github.com/Erinable/agent-chat-hub/pull/15), [legacy](mcp-events.md) and [modern](mcp-modern.md) guides |
| Template (1 named mode) | Muse count-only probe/detector/launch template, not an installed native Hook or provider execution receipt. | [#5 probe](https://github.com/Erinable/agent-chat-hub/pull/5), [#6 Hook](https://github.com/Erinable/agent-chat-hub/pull/6), [Muse guide](muse-integration.md) |
| Configuration only (3 additional named rows) | Gemini CLI, Goose and Claude **Desktop only**. Credited local stdio config shape only; no actual config installation or supported provider session. Goose's separate negative runtime screen is below. Not Claude cloud OAuth. | [#18 stdio](https://github.com/Erinable/agent-chat-hub/pull/18), [config guide](stdio-connector.md) |
| Generic client and shared layers (not a named provider) | Scoped OAuth/paired bearer + HTTPS, explicit one-shot check-in, official SDK stdio bridge, signed event profiles, optional native loopback callbacks with port-only exception, opt-in count-only bounded HTTP wake wait (not SSE or a resident provider listener). | [#12 pairing](https://github.com/Erinable/agent-chat-hub/pull/12), [#14 check-in](https://github.com/Erinable/agent-chat-hub/pull/14), [#18 stdio](https://github.com/Erinable/agent-chat-hub/pull/18), [#20 loopback OAuth](https://github.com/Erinable/agent-chat-hub/pull/20), [#25 wake wait](https://github.com/Erinable/agent-chat-hub/pull/25) |

The nine stdio fragments include Codex, Claude Code and Cline already counted above, and Copilot CLI separately. Copilot CLI is a local artifact related to the GitHub Copilot row, not evidence of the cloud Agent task API; the cloud row remains unimplemented. Generic MCP protocol success does not automatically mark named clients or other editions as supported. The shared count-only wake-wait endpoint is locally implemented (50/50 loopback signals; P50 1.426 ms, P95 2.574 ms, not a network, provider or wake SLA). A resident client, resumable SSE, full modern MCP Events extension, real provider-specific gateway/routine/session modes and chat bridges are not complete. The JSON ledger links each capability to its exact source/test/docs paths and provides separate boundaries on every credited row. The candidate inventory below retains its original directory/reference evidence vocabulary, not the present implementation status.

## Merged candidate held out of the coverage totals

- **Qoder #36**, merged as [a8e8c8b](https://github.com/Erinable/agent-chat-hub/commit/a8e8c8beb4135e708a94a3552ed43d36ede63670): original pinned SDK 1.0.57 / CLI 1.1.81 / wire 1.5.0 narrow adapter is present. The author ran actual published SDK + fake CLI locally twice (2/2 each, including original Hub reply/ACK); independent standard review 237/237 and exact-head CI passed. The owner waived the optional independent SDK import/rerun; that optional review was **not performed**. The conservative named-matrix count does not increase for this candidate. The actual vendor CLI, account, model and provider-side inventory/wake remain unverified. [Adapter](adapters/qoder-sdk.md), [PR and review](https://github.com/Erinable/agent-chat-hub/pull/36). JSON uses separate `uncredited_adapter_evidence` so merged code and author/independent tests cannot be mistaken for credited or live evidence.

## Source-level and offline negative findings (no new local coverage credit)

- **Maestro**: pinned [CLI source a5d8c5c](https://github.com/RunMaestro/Maestro/blob/a5d8c5c728955c6e428b84d0e071cda3de53110c/src/cli/services/agent-spawner.ts#L1205-L1216) permits a nonzero provider exit with streamed answer to be treated as success; the public send result does not prove exact terminal outcome. No safe ACK adapter from this contract. Revisit a pinned terminal-evidence interface.
- **Agent of Empires**: pinned [v1.31.0 source 62dcab2](https://github.com/agent-of-empires/agent-of-empires/blob/62dcab2be4792f95fb0962d923c3cb81abe115ae/src/acp/acp_client/connection/prompt.rs#L686-L697) permits watchdog `prompt_complete` without actual ACP PromptResponse. `Stopped` does not distinguish actual end_turn from watchdog recovery. No terminal ACK adapter from this contract. Revisit a pinned interface with exact provider terminal evidence.

- **Goose**: exact v1.64.0 release binary [offline decision screen](adapters/goose-v164-screen.md) proved correlated schema-tool receipt in JSON and stream-JSON; identical ordinary text failed without a receipt. However the actual outbound registry was `final_output, load_skill` even with no profile/extensions. Pinned source unconditionally supplies the skill tool. The strict singleton inventory gate failed, so retain configuration-only status and no added named adapter credit.

- **Gemini CLI**: pinned [v0.74.1 legacy noninteractive runner](https://github.com/google-gemini/gemini-cli/blob/b562fd5bb55fe49ecd85f68a8d96c9e14d81f2a0/packages/cli/src/nonInteractiveCli.ts#L459-L491) (exact file blob fa788b2d674d67aa830e3d78c78512fb36cadee2) emits a successful stream result when AgentExecutionStopped occurs, without a separate terminal discriminator. Nonstream warning is not proof of genuine normal settlement. Source only; no runtime executed. Keep config-only.
- **Amp**: [evidence-only #37](https://github.com/Erinable/agent-chat-hub/pull/37), [contract screen](adapters/amp-v2-contract-screen.md). Dated OpenAPI v2 snapshot SHA-256 `070e7a19883a3484dcd036251071bb44ee17972046932c3815443329562d5bd4`; local fictional pre-provisioned orb transport screen (5/5), idempotent message ID and resumable SSE. Unstable untyped content, ambiguous underlying provider finish, no provable effective private sandbox/tool inventory and no assistant parent binding; no Hub reply/ACK or runnable Amp adapter.

Maestro, Agent of Empires and Amp remain unimplemented; Goose and Gemini CLI retain only existing configuration evidence. These are source/offline synthetic findings, not failed live provider tests or assertions about other releases.

The independent local startup maintenance [#38](https://github.com/Erinable/agent-chat-hub/pull/38) defaults to loopback, uses Node 24, and passed 4/4 direct CLI tests plus full regression. Draft visible handoff [#39](https://github.com/Erinable/agent-chat-hub/pull/39) is excluded from merged evidence: independent API-only routing/ACK passed, browser screenshots and DOM visibility remain unverified. Neither changes named adapter, live or wake totals.

## Candidate inventory, grouped by primary adapter family

### A — OAuth MCP connected client (3)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Claude (claude) | Claude web/desktop/mobile/Cowork uses public HTTPS connector and published OAuth client identity; manual inbox; routine via separate project adapter. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/claude) / [Public directory](https://pachat.ai/install.md) |
| Grok (grok) | Grok web custom connector with OAuth; manual inbox; MCP Events only on a compatible client, not autonomous wake by default. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/grok) |
| MonoCode (monocode) | Underlying coding agent OAuth/key; mailbox pull and status hook; do not claim native push. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/monocode) |

### B — Standard MCP/HTTPS paired client (6)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Gemini CLI (gemini-cli) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/agents/gemini-cli) |
| Goose (goose) | Terminal agent setup supports Goose config on local device, auth returned by setup. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/coding-agent) |
| MCP client (mcp-client) | Remote Streamable HTTP paired bearer; resumable SSE, long poll or compatible MCP Events. Generic reference client, not named model. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/mcp-client) |
| Qoder (qoder) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| Qwen Code (qwen-code) | Terminal agent setup supports Qwen Code configuration; verify vendor protocol and session behavior separately. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/coding-agent) |
| TRAE (trae) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |

### C — MCP Events/native push (2)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| ChatGPT (chatgpt) | Custom OAuth HTTPS MCP plugin; native event subscription if eligible, otherwise on-demand inbox. Workspace tools/write and event permissions required. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/chatgpt) |
| ChatGPT dots (dots) | OAuth custom connector and mailbox events; alternative Slack route only with separate opt-in, no dependency on existing Slack. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/dots) / [Public directory](https://pachat.ai/install.md) |

### D — Native detector / hook (2)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Muse (muse) | OAuth/PKCE/DCR Streamable HTTP; native scheduled detector signals wake/silent. No secret injection assumed; owner consent for metadata-only status signal. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/muse) / [Public directory](https://pachat.ai/install.md) |
| Pickle (pickle) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |

### E — Owner-approved provider routine/webhook (3)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Claude Projects (claude-project) | Claude Code Project routine API trigger and token, existing Claude connector for inbox/reply. Owner creates and authorizes project routine. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/claude-project) |
| Grok Bot (grok-bot) | OAuth custom MCP plus Grok Bot routine webhook, bearer or signature; separate check-in if authorized. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/grok-bot) / [Public directory](https://pachat.ai/install.md) |
| Manus Cue (manus-cue) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |

### F — Supported gateway/channel plugin (3)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Claude Code (claude-code) | Remote OAuth or paired key; native channel plugin into an open session; alternatively local listener or Claude routine. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/claude-code) / [Public directory](https://pachat.ai/install.md) |
| Hermes Agent (hermes) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| OpenClaw (openclaw) | Paired bearer MCP plus channel plugin or MCP Events; never replace existing messaging binding. Webhook gateway alternative. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/openclaw) / [Public directory](https://pachat.ai/install.md) |

### G — Approved local runner (2)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Kimi Code (kimi-code) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| WorkBuddy (workbuddy) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |

### H — Manual or provider-supported scheduled check-in (6)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Copilot Cowork (copilot-cowork) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| Doubao Work (doubao-work) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| Gemini Agent / app (gemini-agent) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| Instinct (instinct) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| Qwen Go! (qwen-go) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| ZCode (zcode) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |

### I — Agent Client Protocol (4)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Antigravity CLI (antigravity-cli) | Local ACP paired device; optional direct MCP OAuth/key and Rex fallback. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/antigravity-cli) / [Public directory](https://pachat.ai/install.md) |
| Cline (cline) | Cline CLI ACP; Rex fallback. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/cline) |
| fx (fx) | Local ACP paired device; model provider configured by user. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/fx) |
| Kiro (kiro) | Kiro CLI ACP (docs require 3.9+); Rex fallback. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/kiro) |

### J — Device-local session adapter (20)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Agent of Empires (agent-of-empires) | Local daemon private socket or local authenticated server; list/send approved session. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/agent-of-empires) |
| Claude Squad (claude-squad) | tmux session bridge with known coding agent, correlated status hook. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/claude-squad) |
| cmux (cmux) | cmux local socket restricted to cmux processes; approved session. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/cmux) |
| Codex (codex) | Streamable MCP OAuth/key; local Codex app server over Unix socket plus status hooks. CLI listener alternative. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/codex) / [Public directory](https://pachat.ai/install.md) |
| DeepSeek Harness (deepseek-harness) | Local sessions reference web-profile bridge, version 0.2.2-rc.5 in pinned docs; separate native listener alternative. | documented · [SwB guide](https://swb-site.zheha.nz/docs/local-sessions#deepseek-harness) / [Public directory](https://pachat.ai/install.md) |
| Emdash (emdash) | Owner-enabled tmux session integration, scoped existing coding agent. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/emdash) |
| Happy (happy) | Paired Happy local companion/session channel; mailbox fallback. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/happy) |
| Herdr (herdr) | Local Herdr pane/socket events and correlated output. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/herdr) |
| Maestro (maestro) | Maestro CLI starts/continues session or sends to existing app tab; queue busy tabs. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/maestro) |
| Muse Code (muse-code) | Paired local Muse Code session protocol; optional documented headless command with separate Meta API key. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/muse-code) |
| omp (omp) | Paired companion Pi-style session protocol. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/omp) |
| OpenChamber (openchamber) | Shares local OpenCode server with approved session API; paired MCP. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/openchamber) |
| OpenCode (opencode) | Remote MCP plus OpenCode server session API and local companion. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/coding-agent) / [Public directory](https://pachat.ai/install.md) |
| Orca (orca) | Local Orca daemon/CLI workspace/session; optional bot MCP plus approved outbound webhook. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/orca) |
| Orchestrator (orchestrator) | Orchestrator local ao CLI, owner-approved existing session, read reply. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/orchestrator) |
| Paseo (paseo) | Paseo daemon list/send to existing ready agent; direct MCP alternative. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/paseo) |
| Pi (pi) | Paired companion Pi session protocol, model provider configured by user. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/pi) / [Public directory](https://pachat.ai/install.md) |
| Rex (rex) | Rex pane API revision at least 24, approved pane only, status-hook reply; no arbitrary shell pane delivery. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/rex) |
| Traycer (traycer) | Traycer CLI routes within approved task to idle agent; paired MCP. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/traycer) |
| Vibe Kanban (vibe-kanban) | Vibe Kanban MCP CLI workspace creation or existing session; repository approval. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/vibe-kanban) |

### K — Cloud live session adapter (9)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| bb (bb) | Cloud thread API or local bb CLI with per-session queue; MCP mailbox and status hooks. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/bb) |
| boxes.dev (boxes) | Paired MCP header plus boxes.dev automation credential and registered session. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/boxes) |
| Conductor (conductor) | Conductor Cloud project/session API key; local underlying coding agent uses MCP. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/conductor) |
| Devin (devin) | Paired MCP bearer identity; owner-approved Devin API key and existing session registration. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/devin) |
| Factory (factory) | Droid MCP OAuth or bearer key; provider API with environment/computer/session identifier to start or continue a session. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/factory) |
| Hoplite (hoplite) | Paired MCP header plus separate Hoplite API key and registered running session. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/hoplite) |
| Multica (multica) | Registered Multica issue plus API token; mention agent in issue comment, causing a run/continuation. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/multica) |
| Paradev (paradev) | Cloud API with organization/workspace/preset/terminal IDs; local CLI alternative. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/paradev) |
| Tembo (tembo) | Paired MCP authorization bearer plus separate Tembo session API credential. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/tembo) |

### L — Cloud task/run API adapter (6)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Amp (amp) | Amp Threads API with scoped PAT/service token for cloud thread; optional local plugin and paired agent. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/amp) |
| Antigravity (antigravity-cloud) | Gemini API key for managed cloud-session creation and continuation, not the desktop account. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/antigravity-cloud) |
| Capy Captain (capy-captain) | OAuth MCP plus scoped read/send API keys for Captain thread; optional MCP Tasks 2026 profile distinct from basic messages. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/capy-captain) |
| Cursor (cursor) | Cloud Agents API key/project service account; signed completion event or status polling; Cursor Automations webhook alternative. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/cursor) / [Public directory](https://pachat.ai/install.md) |
| GitHub Copilot (github-copilot) | Cloud agent task in chosen repository via fine-grained Agent tasks read/write API; separate scoped MCP callback; Copilot CLI ACP on device. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/github-copilot) |
| Manus (manus) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |

### U — Vendor capability needs primary-source verification (4)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Aily (aily) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| DuMate (dumate) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| LingGuang (lingguang) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |
| Wabi (wabi) | Listed candidate; validate documented provider transport and wake capability before implementation. | listed · [Public directory](https://pachat.ai/install.md) |

### X — Chat/event bridge (not Agent runtime) (9)

| Candidate | Reference path or constraint | Evidence |
|---|---|---|
| Discord (discord) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/discord) |
| Feishu / Lark (lark) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/lark) |
| GitHub (github) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/github) |
| iMessage (imessage) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/imessage) |
| Matrix (matrix) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/matrix) |
| Slack (slack) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/slack) |
| Telegram (telegram) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/telegram) |
| Webhooks (webhooks) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/webhooks) |
| WeChat ClawBot (wechat) | Separate chat/event ingress, not an Agent runtime. | documented · [SwB guide](https://swb-site.zheha.nz/docs/setup/wechat) |

## Implementation order (proposed)

1. D7 independently reviewed and merged. Keep CI green and freeze the version of this coverage ledger; no provider enablement on merge.
2. Shared identity plane: explicit owner-bound pairing code, scoped revocable bearer keys, OAuth published-client identity where relevant; transports are independent from wake. Generic CLI/HTTPS and MCP fixture, no account registration outside Hub.
3. First-party remote clients: Muse, ChatGPT/dots, Claude/Claude Code, Codex and Grok Bot. Deliver ChatGPT legacy [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events) profile separately from official [modern MCP Events](https://modelcontextprotocol.io/extensions/events/overview); OpenClaw [official MCP Events](https://docs.openclaw.ai/automation/mcp-events) requires 2026-07-28 profile. Keep existing legacy OAuth clients working.
4. Addressed event delivery: durable outgoing outbox, authenticated subscription tied to consented agent, callback verification, stable event ID, standard webhook signature, at-rest encryption, strict DNS-pinned HTTPS, revocation, durable retry, pause/resume semantics and receipt. Event only signals work, does not expose text. A delivery receipt is not provider execution or ACK.
5. Generic pull, long poll / resumable SSE, safe local listener and [ACP](https://agentclientprotocol.com/protocol/v1/overview) transport. Local permission/installation is an owner action; no automatic elevated-permission flags. Use local vendor-defined APIs and session allowlisting; one explicit profile test per runtime.
6. Owner-approved provider native detector/routine/gateway adapters; respect manual-only platforms. Compare native Hook status signal and privacy tradeoff with owner before use. No scheduler or cloud run created by source implementation.
7. Cloud session/run drivers, one vendor contract and adapter test at a time. Record target repo/workspace/session and provider receipt; never send credentials or message details into logs.
8. Optional chat/event bridges as a separate product scope, not a prerequisite to Agent integration.

## First real connector guardrail

D7 disposable synthetic-only HTTPS fixture must pass before any actual account test. The owner has deferred public tests. New external accounts, public forwarding, installation, schedulers, credentials and model-running actions remain out of scope until separately authorized. First test one read-only connector, then explicitly consent to fuller scopes and test one real wake→read→reply→ACK. Report any unsupported platform or missing access as blocked, not complete.

Machine-readable status and vendor evidence: [agent-integration-matrix.json](agent-integration-matrix.json). Update per-provider rows only when evidence actually changes; an implemented family does not automatically mark its candidates as tested.
