# Asynchronous cloud provider check-in bridge

The [Manus v2](manus-v2.md), [Devin v3](devin-v3.md), [Factory Execute v0](factory-v0.md) and [Cursor Cloud Agents v1](cursor-v1.md) contract adapters
can now serve as the one-shot check-in worker's handler. This code is
deliberately disabled for real network until the operator explicitly
enables it. No real provider account, key, session, cost, scheduled task,
hook or model has been used in this gate.

When the handler submits a new job, it first persists the submission
state in its private provider-job database. The check-in worker gets a
defer decision, leaving the original Hub message unacknowledged. A future
**explicitly invoked** check-in consults the same provider job and submits
no duplicate. An uncertain create, provider waiting for approval or
suspended/failed state returns needs-review and does not auto-approve,
resume or acknowledge the item. Once the provider confirms a valid final
reply, the worker persists its own business decision, sends with the Hub
idempotency key, verifies the original-handle reply receipt and ACKs the
handled prefix. A separate room can still progress during a defer.

For future authorized real use, the entry point is
`src/cloud/checkin-handler.js`. It requires a distinct private mode-0600
provider auth file and private jobs database, stable connection label
unique to the Hub/provider account, explicit provider configuration,
and `--allow-network`. New submissions additionally require
`--allow-submit`; omitting it does not create jobs. The operator must
confirm the real provider's permissions, cost and intended processing of
private message data. No credentials are passed as literal CLI arguments.
For Manus, configure auth kind (OAuth token or API key) and profile.
For Devin, configure exact organization, mode, ACU limit and verified
cloud platform label. For Factory use an approved clean disposable environment,
explicit model and reasoning effort with the provider API key. Allow for
provisioning time and verify effective environment permissions and cost;
see the Factory-specific guide. For Cursor select an explicit permitted model and
review its no-repo plan-mode cloud permissions. Existing jobs continue only under the same local
connection label and input fingerprint. The job store retains response text
and remote IDs; keep it private, and reconcile original Hub ACKs before
deleting any job state. It is not an encrypted database.

The real handler never installs polling or other automation. A caller may
later arrange an authorized wake mechanism separately; it must interpret
JSON status, not simply process exit zero.

## Local end-to-end evidence

`node --test test/cloud-checkin-e2e.test.js` starts an actual loopback Hub
and check-in subprocess, which launches a fixture-only cloud handler
using the production provider adapter code and injected simulated
HTTP responses. For each provider: one submitted job, running/pending
across process restart, waiting/needs-review with no ACK, then one
structured final business reply and ACK and another no-op run.
The ambiguous-submit test verifies one outbound synthetic create across
restarts and no Hub reply/ACK; separate-room progress verifies no cursor
crossing. No actual provider API request or hosted wake is tested.
