# Devin v3 organization session adapter (isolated API contract)

An original implementation against the official
[Create Session v3](https://docs.devin.ai/api-reference/v3/sessions/post-organizations-sessions.md),
[Get Session v3](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session.md)
and [common flows](https://docs.devin.ai/api-reference/common-flows).
The test transport is fake. No real Devin account, service user, API token,
session, model, repository, task or webhook is configured or invoked.

The future owner-approved client must supply an organization-scoped
credential, exact organization ID, explicit lite/normal mode, positive
ACU limit (the local adapter caps the configuration at 100), and an
operator-verified cloud platform label. The API's platform labels
depend on the organization, and can refer to owner-hosted pools;
this adapter cannot establish that the selected label is a cloud VM.
Real use is deferred until this is verified and approved.

The request does not impersonate users, bypass approvals or specify
attachments/snapshots/playbooks. It requests empty repositories,
knowledge and secret lists, disabled memory, disposable session state
and a required structured reply. These request fields are not proof the
provider's inherited settings or tools cannot act; the owner must verify
effective provider permissions before sending private message content.

Only the fixed HTTPS API origin and exact organization/session paths
are used; redirection is refused, response bodies bounded and provider
errors categorized. The local job store records first-submit state
before sending. No idempotency key is assumed for the v3 create endpoint;
a lost response, conflict or ambiguous success stops for reconciliation,
never blindly starts another session.

A running session is not necessarily working: explicit waiting-for-user
or waiting-for-approval returns needs-review, never auto-approves or
sends a provider message. Suspended sessions are not resumed. A final
reply requires the endpoint's explicit finished status detail and valid
structured output, not merely an exit or a nonempty message. Reported
unexpected child sessions or pull requests cause needs-review.
The result is persisted across restart. Hub reply and ACK remain
separate tasks.

Tests use synthetic response bodies and real local SQLite state, verify
the documented request and identity, budget/permissions fields, absence
of duplicate creation on restart/loss, waiting/credits/partial status,
successful structured response, foreign organization and side-effect
indicators. No real model or provider-side wake is proven.
