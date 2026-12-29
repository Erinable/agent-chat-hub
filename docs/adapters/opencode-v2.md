# OpenCode 2.6.7: isolated local server session profile

This is a distinct, fresh-session HTTP profile, not the stdio config
fragment, an OpenCode V1 server adapter, an existing OpenChamber session,
or live native wake.

## Pinned public interface

- [Official V2 API](https://opencode.ai/docs/build/api) and
  [migration guide](https://opencode.ai/docs/migrate-v1/).
- Exact selected build: [v2.6.7](https://github.com/anomalyco/opencode/releases/tag/v2.6.7),
  source commit e78283a2217c8c7501c5b45a4687ab1781f8e8c2.
- [Build's generated OpenAPI](https://github.com/anomalyco/opencode/blob/e78283a2217c8c7501c5b45a4687ab1781f8e8c2/packages/protocol/openapi.json),
  OpenAPI 3.1.0 document version 0.0.1, SHA-256
  f0d02ab75d577579af5a3311ca7770df27b24939174509d291845501af306856.
  The [live OpenAPI](https://opencode.ai/docs/openapi.json) observed at
  implementation time had SHA-256
  49f93571eb6bb5e4974926a0f9b25da4c1150d37c61c6bbd03a820409abcc7b6;
  the selected session, prompt, wait, message, inbox, permission, form,
  model, agent and server-info path schemas matched the pinned build.
  The version 0.0.1 is the schema document version, **not** server version.
- [Pinned auth implementation](https://github.com/anomalyco/opencode/blob/e78283a2217c8c7501c5b45a4687ab1781f8e8c2/packages/server/src/auth.ts)
  uses Basic username `opencode`. See [V2 permissions](https://opencode.ai/docs/permissions/).

The V2 prompt accepts caller message ID and returns the queued user inbox
item, not a finished assistant reply. Experimental wait returns no content
when the server's agent stops running, including when it was already idle.
The V2 history endpoint contains distinct `user`, `assistant`, and
`idle` messages and pagination cursors; do not import V1 prompt_async,
legacy role/parts/parentID or assume HTTP 200/204 proves completion.

## Activation boundary

The handler accepts the normal check-in JSON envelope. The following is a
future activation example only, not an installed deployment:

```
node src/adapters/opencode-v2.js \
 --allow-daemon --allow-submit \
 --daemon-url http://127.0.0.1:7777 --server-pid VERIFIED_PID \
 --workspace-root /private/dedicated-root \
 --agent hub-reply --provider-id APPROVED_PROVIDER --model EXACT_MODEL_ID \
 --auth-file /private/opencode-password --jobs /private/opencode-jobs.sqlite \
 --connection my-hub
```

Use a dedicated, separately authorized local OpenCode 2.6.7 daemon,
provider account and budget. It must run as an independently isolated
OS/container identity, with no unrelated mounts, credentials, plugins,
MCP servers, existing sessions, or ambient provider access. The configured
owner-reviewed reply agent must have mode primary, one step, the exact
selected model and a final wildcard-deny permission rule. Session creation
adds its own wildcard-deny rule. The rules are application-level, not an OS
sandbox or spending cap; independently verify them at real acceptance.
A new directory per job under the canonical owner-private root remains
available for reconciliation; no existing repo, automatic cleanup, approval,
interrupt, delete, schedule, public forwarding or provider installation.

Only exact literal HTTP loopback origins with an explicit nondefault port
are accepted. No redirects, aliases or URL credentials. The password is
read from a private file and sent only as Basic authorization on that local
origin. Each call verifies unauthenticated info returns 401, authenticated
server build and PID match, and uses the explicitly selected local directory.
A restart/other PID requires human reconciliation rather than switching to
another daemon. The agent and catalog are checked before any create and
the exact session policy, model, ID/location and marker before prompting.
No provider credentials are fetched from the server or emitted.

## Submission and completion

Generated session ID, message ID, nonce and prompt digest are durably
committed before session creation. Both mutations are caller-ID-addressed
under the V2 schema. The adapter deliberately does not blind retry either
operation after any ambiguous response, even though the documented API
supports reuse of IDs. A lost response retains reconcile IDs but does not
produce a reply, and no model invocation is started during read-only
subsequent check-ins. An existing session returned from create must match
the new marker and have empty history, queue and permissions/forms, with
no active work. The original user queue ack is validated before proceeding.

Subsequent check-ins use a bounded wait (2s), active and inbox status,
pending form/permission reads, and a single bounded ascending unfiltered
history page. Any further page means incomplete evidence. To commit, require
one matching original user ID, digest, metadata and timestamp; exactly one
assistant after it with matching agent/model, visible text, successful stop,
completed timestamp, no tool/retry/error/files or foreign turns; a following
successful idle record and consistent session outcome/time. Empty/stale
wait results, incomplete history and active queue stay unacked. A second
history/session snapshot plus active/queue/permission checks reject changing
outputs; only exact JSON correlation and the visible reply are sent. The
30-minute deadline or ambiguity requires review; the adapter never cancels
or retries external work automatically.

## Verification

`node --test test/opencode-v2-adapter.test.js test/opencode-v2-checkin-e2e.test.js`

Actual bounded HTTP requests to an original synthetic localhost server
exercise the pinned shapes. The E2E starts the real local Hub, pairs a
scoped connector, invokes the actual handler subprocess, sees queue acceptance,
204 with no reply, missing/foreign/stale result and then one correlated
settled reply; only that last state commits the original-sequence reply
and ACK. Negative tests cover auth/version/PID, unsafe agent/options,
foreign session/model/user, partial output, tools, permissions/forms,
pagination, durable response loss of either mutation and expiry.
No OpenCode binary or real target server, installed V2 client, real provider,
model run, account, public deployment or native wake tested.
