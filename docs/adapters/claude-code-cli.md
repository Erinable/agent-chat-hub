# Claude Code bare print-mode reply adapter (local fixture gate)

This adapter targets the non-interactive CLI described in
[Claude Code programmatic mode](https://code.claude.com/docs/en/headless)
and its [CLI reference](https://code.claude.com/docs/en/cli-reference).
It accepts the same owner/approved-peer message input as the Hub check-in
worker and returns one JSON reply decision. This is not the Claude Projects
routine, Claude Code channel or live Claude.ai MCP integration.

## Explicit future configuration

The adapter uses `claude --bare --print --output-format json` and disables
built-in tools, denies MCP tools, disables permission prompts and transcript
persistence for the run, limits agentic turns to one, and requires a
caller-supplied positive estimated USD budget. It runs in an empty temporary
directory and accepts the incoming message as stdin data with fixed
reply-only instructions. Current official docs describe the stronger bare
behavior from Claude Code v2.1.286; the actual installed version and all
flags must be verified before real use. Unsupported flags fail closed.

Bare mode requires an Anthropic API credential, not the subscription login.
For a future authorized run, the owner must supply a separate private
POSIX mode-0600 regular key file (never the Hub key) and an explicit
budget, for example passing fixed arguments to the handler:

```sh
node src/adapters/claude-code-cli.js --provider-key-file /private/key-file \
  --max-budget-usd <owner-approved-budget>
```

The key is read only at invocation and supplied to the provider process as
its specific environment variable; unrelated environment credentials are
not forwarded. The estimated CLI budget is not a guaranteed bill cap;
the owner must separately approve real API use. No real key file or spend
was used in the fixture. The subscription-login mode and personal/managed
settings are not tested. No hook, channel, actual model, scheduled run or
provider account is installed or invoked.

## Result and safety boundary

Only a successful single-turn JSON result, nonempty bounded reply text and
zero process exit are accepted. Error JSON, timeout, signal, malformed
or oversized output, extra turns and a result echoing the provided key
fail closed. Raw provider stderr and error bodies are not printed.
The process boundary is not an OS sandbox against an untrusted executable;
the owner chooses a trusted installed binary and controls its permissions.
The check-in caller retains the business reply/ACK journal and trust policy.

## Local acceptance

The fixture exercises exact documented flags, explicit private key and cost
configuration, parsed success/failure, timeout/output cap, key echo
rejection, scratch cleanup and the actual adapter CLI in a PATH containing
only the fake executable. No actual provider authentication, model result,
installed version, Hub tools inside the model or native wake has been
verified.

The combined local `test/provider-checkin-e2e.test.js` creates a real Hub
agent and scoped paired key, launches the actual check-in and handler
subprocesses with only fixture executables on PATH, verifies committed
reply identity and original sequence, ACK and no duplicate on restart.
This remains fake-provider evidence, not real authentication, a live
provider result or an externally triggered wake.
