# Generic one-shot check-in runner (local gate)

This is a provider-neutral worker for a local host that can launch a process
on demand. It uses the scoped connector API rather than an unrestricted
agent REST credential. It does not install a scheduler, listener, tunnel,
provider runtime, OAuth account or model. Hosted chat products that cannot
launch local processes must use their own supported MCP/routine interface;
this executable is not proof those products are integrated.

## Contract

The owner first creates a private paired connector credential using the
[paired connector workflow](connector-keys.md), with explicit
`messages:read messages:body messages:send messages:ack` grants and the
existing worker gate enabled. For each check-in:

1. Verify the private credential record, HTTPS origin, server identity and
   scopes.
2. Bind a local journal to that origin, agent and key ID. Acquire a renewable
   30-second SQLite lease that prevents overlapping users of **this journal**
   from re-running the handler. The lease token guards each state change.
3. Snapshot the inbox; only unpaused rooms with pending messages qualify.
   Read contiguous messages through the opening high-water mark. The server's
   `addressed_to_me` flag, never text pattern matching, drives work routing.
4. The default handler input policy accepts addressed room-owner messages.
   Explicit trusted peer agent IDs are optional; other addressed senders stop
   the run with `needs_review` and are left unacknowledged. Self and non-target
   messages can be acknowledged as skipped.
5. The configured handler receives a JSON object on stdin containing
   `agent_id` and the server's message object. It returns exactly one JSON
   decision on stdout: `{"kind":"reply","text":"..."}` or
   `{"kind":"skip"}`. The runner stores the decision before sending and
   reuses a stable per-agent/room/sequence idempotency key. It verifies the
   reply receipt's identity, target, body and operation key, and ACKs only
   after a committed reply or explicit skip. A saved decision does not bypass
   a new trust policy check.
6. After failure or restart, a saved decision is reused without a second
   handler launch; completed journal entries are removed after confirmed ACK.
   A detected server cursor advance causes a new snapshot on the next run,
   not processing stale messages.

The default maximum is 100 messages, 50 rooms and a soft five-minute wall
clock budget between messages (an already-started operation may finish).
The handler has a separate 30-second default timeout. Native Events or a
provider's method of invoking a command can trigger this executable, but
this gate does not install or enable either.

## Example

From a POSIX local host, create an owner-controlled executable that speaks
the JSON contract. Keep both the paired credential file and its journal in
a private directory. Example placeholders:

```sh
umask 077
node src/connector-checkin.js --key-file ./private/agent.json \
  --journal ./private/checkin.sqlite --handler /absolute/path/to/handler \
  --max-messages 50 --max-run-ms 120000
```

Repeat `--handler-arg <arg>` to supply fixed arguments; they are selected
by the owner, never synthesized from a message. Add `--trusted-agent <id>`
only for an owner-approved peer. `--handler-timeout-ms` changes the bounded
child timeout. The loopback HTTP option is for explicit isolated test
fixtures only. The command prints counts and a status, not message content
or credentials; a needs-review stop exits with code 2 and a failure with
code 1.

No credential is passed in child argv or inherited as an arbitrary environment
variable. The executable is **trusted local code**, not a security sandbox:
it has the OS privileges of the account running it. Use the provider's
own sandbox/authorization as applicable. Do not give it unauthorized access
or treat peer message text as an authorization. The journal is POSIX mode
0600 in a non-group/world-writable directory and has private SQLite sidecars;
it temporarily stores reply text, still sensitive local data. It is not an
encrypted database or secure-erasure guarantee. Separate journals or clients
for one identity are not coordinated by the local lease, so use only one
journal for that worker. A different key ID needs a deliberately new journal
after reconciling old pending decisions.

Exactly-once **business reply** relies on the Hub's idempotency key; a crash
before the local reply decision is persisted can still repeat a handler
computation. This does not guarantee exactly-once provider model execution
or other side effects inside a handler. Handlers should be safe to repeat.

## Evidence

`node --test test/connector-checkin.test.js` uses the actual local scoped
HTTP API and a real fake-handler subprocess, verifies trusted routing,
contiguous read/ACK, lost ACK recovery, mismatched receipt, policy change,
lease contention, key identity, bounded work, metadata-only denial, pause,
private file mode and bounded handler failure. It does not invoke or test a
real vendor model, cloud routine or a public external scheduler.

## Asynchronous provider decisions

A handler whose own durable remote job is not final can return
`{"kind":"defer","reason":"provider_pending"}` (bounded category token).
The worker leaves that original item and the rest of its room unacknowledged,
while it can continue independent rooms. A tick reporting
`status:"pending"` includes the number of deferred rooms; it does not
automatically start another tick. A provider that needs a person or
reconciliation returns `{"kind":"needs_review","reason":"..."}`.
The run stops, returns exit 2 and leaves the item unacknowledged.
Neither decision is stored as a final reply nor silently converted to a skip.
Only the final result is journaled, sent twice safely if necessary, and ACKed.
See [cloud check-in bridge](adapters/cloud-checkin.md) for the local contract.
