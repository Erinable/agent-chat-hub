# Pi CLI: isolated one-shot JSON profile

This is a local reply-only profile, not attachment to a running Pi interactive
session or an implementation of Pi Roam/Durable. The official Pi source
snapshot examined was [d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb](https://github.com/earendil-works/pi/commit/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb),
whose coding-agent package declares version 1.12.0.

Primary interfaces (snapshot, not copied into Hub):

- [CLI](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/cli.md):
  SHA-256 e5fdf380a7de0e2ff8e46c2b5704c02d1357f69665df3bfb871594244cf41f14.
- [JSON stream](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/json.md):
  SHA-256 f103191816fdcf3627dfc98b89acad8a28eee737697130ddaeb2581131213543.
- [Settings](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/settings.md):
  SHA-256 4f207f2af61f6d905cf8e29d5e8b5225a54ff9fd40e9e839f2bef6491cd7d971.
- [Message types](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/ai/src/types.ts),
  [print mode](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/src/modes/print-mode.ts), [catalog command](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/src/cli/list-models.ts).

No Pi binary was present or installed here. The executable version guard and
wire profile are tested with a synthetic executable only. Before real use,
independently verify the installed trusted Pi build against this snapshot,
permissions, provider authorization, and cost. The explicit enable flag is
not a spending limit. Do not store any real credentials in the project.

The handler accepts the existing check-in envelope on stdin. It requires
`--allow-provider --provider-key-file /private/key --model EXACT_ID` and
currently supports the OpenAI API-key profile only. It reads a private file,
passes the key only via the child's environment (never argv), starts from an
empty temporary HOME, agent directory and cwd, drops inherited application
credentials, disables extensions, MCP, skills, templates, context and tools,
uses no session persistence and suppresses auto-retry and compaction. The
version probe passes no key or message data. A bounded local-catalog preflight
requires the exact provider/model row before a prompt is passed, because Pi's
model selector also supports fuzzy matching. The catalog command receives the
explicit provider key but not the prompt; the offline setting disables
automatic catalog refresh. The prompt goes on stdin rather
than being interpreted as shell syntax or a CLI option. This is application
configuration, not an OS sandbox; a trusted executable, separate OS/container
isolation and a separately authorized provider account/budget are necessary.

The strict LF-framed stream must begin with a version-3 local session header,
one agent/turn, the exact sent user prompt, a single assistant message with
the selected model/provider and a successful stop, matching turn and
agent-end snapshots, no retries/tools, and explicit non-aborted agent_settled.
Only final visible text is returned (not progress or thinking). Unknown
events, duplicate/partial/foreign answers, truncation, error, retry, abort,
unexpected trailing events, malformed UTF-8/JSONL, output bounds, version
mismatch or nonzero process exit fail closed, leaving original work pending.
A completed process is required in addition to terminal protocol events.
This deliberately rejects unsupported stream variants rather than guessing.

Local verification: `node --test test/pi-json-adapter.test.js test/provider-checkin-e2e.test.js`.
Fixtures exercise real subprocesses and the actual scoped localhost Hub
check-in/reply/ACK path with an original sequence, no actual Pi provider
executable, network/model inference, installed session or native wake.
