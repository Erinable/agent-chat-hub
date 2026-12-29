# Manus v2 asynchronous cloud adapter (isolated API contract)

An original implementation against Manus's official
[task.create](https://open.manus.ai/docs/v2/task.create),
[task.detail](https://open.manus.ai/docs/v2/task.detail),
[task.listMessages](https://open.manus.ai/docs/v2/task.listMessages),
[task lifecycle](https://open.manus.ai/docs/v2/task-lifecycle) and
[structured output](https://open.manus.ai/docs/v2/structured-output)
documentation. The test transport is synthetic. No real API credential,
account, cloud task, connector, scheduled poll, model or public webhook has
been configured or used.

## API boundary

The client supports an explicitly supplied OAuth access token (prefer a
task-creating scoped client) or separately approved API key. It sends it
only to the fixed HTTPS Manus API origin using the documented single auth
header. Redirects are disabled, traffic is bounded, raw error bodies are
not returned or logged. Actual network is disabled unless deliberately
enabled by the caller. No authorization is acquired or stored.

The caller supplies an owner-approved Hub message, an explicit lite or
standard profile and an operator-selected stable connection label unique
to that Hub instance and provider account. This label is a local journal
boundary, not proof of the external account. A fresh task request is
private, cloud-sandbox only, clears connectors, permits the provider to
ask for confirmation, and requests a single structured reply. It does not
supply projects, devices, files, other tasks or connectors. Provider-side
skills and other model tools are not proven disabled by this contract.
Real execution, provider access to message data and costs require separate
owner approval and appropriate provider permissions.

## Durable lifecycle

The job store binds the request to the provider/connection, Hub
agent/room/sequence/message identity and a message fingerprint. It
persists the submitting state **before** making a create request, so a
second process or restart never blindly submits that same job again.
When a valid response supplies a task ID, it stores the ID; subsequent
calls check that exact task. If a request is definitively rejected with
certain 4xx statuses, it is terminal. A response loss, timeout, 5xx, rate
limit, malformed or unverified success is treated as uncertain; there
is no automatic resubmit. Reconciliation is a human/authorized operator
step. This intentionally prefers avoiding duplicate cloud tasks/charges
over automatically recovering a possibly never-sent create.

Each subsequent call advances at most one bounded status/result check.
Running or background-unconfirmed tasks remain pending. Waiting status
returns needs-review, never invokes a provider confirmation or sends a
follow-up. Stopped main agent alone is insufficient: a false background
flag and valid successful structured reply are required. A result with
a mismatched task, non-private visibility, a later user message or
invalid value is not a Hub reply. The adapter checks task status again
after extraction. Successful reply text is stored before return and
reused on restart. Provider task completion is not the Hub business
reply or ACK; caller must persist and verify that separately.

The private POSIX SQLite job store is mode 0600, retains task IDs and
reply text (sensitive local state, not encrypted at rest), not raw input
or auth token. No scheduler is created by the library; a caller may
explicitly invoke another status check following an approved wake.
The task creation API's idempotency and real provider completion
semantics have not been independently verified; manual reconciliation
is still needed for an ambiguous submission.

## Local contract tests

`node --test test/manus-cloud-adapter.test.js` uses a fake HTTPS-style
fetch transport and real SQLite restart. It checks explicit enablement,
request body/privacy/connector configuration, one creation across
restart/concurrency, unknown submit loss, definitive rejection, input
binding, waiting, background work, delayed structured result, cursor
page handling, changed task state, task identity and secret echo denial.
No real Manus API traffic or actual provider model output is evidence
from these tests.
