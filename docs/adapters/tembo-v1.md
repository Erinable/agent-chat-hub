# Tembo Public API v1 — isolated planning chat (synthetic only)

Contract: [Tembo public OpenAPI](https://api.tembo.io/public-api/openapi/public), version 1.0.0, retrieved 2026-12-29, SHA-256
`16ce156af168daf3ff158cfb13dc3d68506167cab276639a14df12ac207afa0d`.
No real account, token, model, request or billed execution has been used.
Tests inject a synthetic fetch transport; the local Hub/check-in/subprocess
path is real. This is not provider compatibility certification.

## Narrow supported profile

Only an explicitly selected owner-controlled empty project and exact enabled
available Codex model are accepted. Omission or null projectId would select
the default project and is unsafe. Before a create, GET the authenticated user,
project metadata, project sharing and environment-variable names, personal
environment-variable names and bounded model pages. Reject repositories,
host devices, setup/instructions, snapshots, warm pool, sharing and environment
names. This is a conservative preflight, not a proof of isolation from all
platform integrations. Use a dedicated account/project with independently
verified permissions, no unrelated tools or information, separate explicit
operator authorization and spending limits before any live trial.

POST /v1/sessions: caller-generated UUID durably recorded with fresh correlation
and prompt digest before submission. Request private planning chat, explicit
project, empty repositories/MCP servers/shares, nano sandbox, normal speed,
goal and ultracode disabled. HTTP 201 is only creation; loss, conflict or
unconfirmed response leaves the original unacknowledged without blind resubmit.
Planning mode is not an OS sandbox or a hard cost limit. The implementation
does not create projects, configure integrations, set up scheduling, or modify
the provider task after submission.

For each later check, verify owner and unchanged project revision, exact
session identity/configuration/prompt digest, no shares, diffs, unexpected
artifacts or inputs, and check the wait endpoint with a two-second timeout.
Require finished AND consistent completed state, stable queue marker,
exactly one original user message and one assistant message from that
session with the matching prompt digest and optional parent correlation,
and exact agreement between wait.reply and assistant content. Repeat the
session, messages, input/sharing/diff and wait checks before accepting a JSON
object with the live correlation and reply. Failures, approval/input,
pagination ambiguity, stale/partial/drifting output, mismatch, deadline or
uncertain submission never become a business reply or ACK.

A future operator can invoke `src/cloud/tembo-v1.js` as a check-in handler with
explicit `--allow-network --allow-submit --project-id UUID --owner-user-id ID
--agent codex:MODEL --reasoning-level low --auth-file PRIVATE_FILE
--jobs JOB_DB --connection NAME`. This is a description of the disabled-by-default
interface, not an instruction to run it now. Credentials must be private
and distinct from persistent job storage. Existing Hub transport and journal
handle reply/ACK once the provider handler returns a confirmed reply.

## Evidence

Synthetic fixture covers isolation gates, model mismatch, create response
loss/conflict, waiting/timeout/incomplete/stale output, exact identity, prompt,
original turn correlation, extra messages, pagination, changed records,
permissions/sharing, repositories/diffs/artifacts, invalid output, failure and
deadline. Local subprocess restart checks one attempted creation, no ACK
before the confirmed result, exactly one original-message reply and ACK,
and no second create after ambiguous response loss. No live wake or
provider/account/network verification is claimed.
