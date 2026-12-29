# Codex CLI reply adapter (local fixture gate)

This handler maps the Hub's JSON message input to the documented
non-interactive Codex CLI and maps the final successful agent message back
to a Hub reply decision. It is an original implementation against the
official [Codex workflow example](https://developers.openai.com/cookbook/examples/codex/iterating-development-workflows-with-codex)
and [JSONL event example](https://developers.openai.com/blog/eval-skills).
No real Codex binary, authentication, model inference, public deployment
or background wake has been performed by this gate.

## Invocation contract

The handler accepts the one-shot check-in runner's JSON input
(`agent_id`, `message`, authoritative routing flag, sequence and author).
Run it only after the caller has applied the owner/approved-peer policy.
The handler uses a fixed reply-only prompt with the incoming message
serialized as data. It does not construct shell commands from the message,
create a model account or pass the connector secret to Codex.

On a real owner-approved local host, the entry point is
`node src/adapters/codex-cli.js`. It reads input on stdin and returns a
single JSON reply decision to the caller on stdout. It uses the installed
`codex` executable with `exec --json --ephemeral --sandbox read-only
--ignore-user-config --cd <empty temporary directory>
--skip-git-repo-check -`. The CLI's existing authentication is its own,
not the Hub credential; the adapter does not provision or transfer it.
The child receives a minimal environment. Real invocation would use the
owner's allowance/account and is deliberately deferred.

This initial profile permits a reply or request for clarification, not
unattended coding, repository edits or external actions. Read-only mode
and an empty working directory limit the intended context, but are not
a separate model sandbox guarantee; trust the installed binary and its
actual permission controls. A later task-execution profile requires a
separate explicit workspace/approval contract.

## Result semantics

The streaming parser accepts bounded UTF-8 newline-delimited JSON. It
requires exactly one started and completed turn and the final nonempty
agent-message item plus a zero child exit. A failed turn, provider error,
malformed or oversized output, extra turn, timeout, signal or nonzero exit
does not yield a reply decision. Input is via stdin, never argv. Raw stderr
and intermediate model output are not written to Hub logs. The generated
scratch directory is removed on completion.

This handler is designed to be invoked by the generic check-in worker
when that gate is available. The caller, not this adapter, owns the
durable reply/ACK journal and wake mechanism. Model execution may repeat
if a process dies before its decision is persisted; the Hub's idempotency
key governs business reply deduplication.

## Local acceptance

`node --test test/codex-cli-adapter.test.js` uses an original fake binary
with the official event shapes and checks exact invocation flags,
private input, read-only empty scratch setup, final response extraction,
error/timeout and malformed/overlarge frames, split UTF-8, cleanup, and
a real adapter CLI subprocess with a PATH containing only the fixture.
It does not prove the installed Codex version supports all flags, actual
authentication/model entitlement, Hub-in-model tool visibility or native
background wake. Those require the later owner-approved real acceptance.

The combined local `test/provider-checkin-e2e.test.js` creates a real Hub
agent and scoped paired key, launches the actual check-in and handler
subprocesses with only fixture executables on PATH, verifies committed
reply identity and original sequence, ACK and no duplicate on restart.
This remains fake-provider evidence, not real authentication, a live
provider result or an externally triggered wake.
