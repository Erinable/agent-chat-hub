# Modern 2026-07-28 OpenAI webhook profile (isolated gate)

The Hub has a second, separately opt-in protocol profile for the modern
request envelope described by the [MCP 2026-07-28 HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
and [Discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover).
It uses the OpenAI webhook event contract documented by
[OpenAI](https://developers.openai.com/plugins/build/mcp-events), which is
also the upstream profile named by
[OpenClaw's MCP Events integration](https://docs.openclaw.ai/automation/mcp-events).

This is a narrow local wire/behavior gate, **not** a general MCP 2.0 conformance
claim, not the official [Beta Events extension](https://modelcontextprotocol.io/extensions/events/overview)
and not proof of a live OpenClaw, ChatGPT or dots account. The latter extension
has its own negotiated extension identifier, error codes and additional
delivery/control semantics. This gateway deliberately does not advertise that
extension, poll/push, replay, gap/terminated controls, MRTR, sampling, resources,
prompts, or long-lived subscriptions/listen streams.

## Enable and discover

Set `MCP_MODERN_ENABLED=1` alongside `MCP_ORIGIN` and the existing auth
configuration. `MCP_EVENTS_ENABLED=1` and a private encryption key are
separate requirements for event capability. Both must be enabled for modern
webhook events. D7 explicitly disables both. No real public callback setup
or OpenClaw automation is created by enabling a local test.

Modern requests use POST with the matching version in the header and the
per-request `params._meta`, declared client capabilities and the
`Mcp-Method` header. Tool calls require matching `Mcp-Name`; the gateway
decodes the standardized Base64 sentinel before comparison. For an optional
Mcp-Name accompanying event calls it likewise checks the name. No identity
or authorization is derived from these client-supplied fields.

`server/discover` returns supported wire versions, capability surface
conditioned on the authenticated grant, and conservative private zero-TTL
cache hints. Each modern result carries a complete result tag and server
identity metadata; tool listings also carry private zero-TTL hints. Missing
metadata and header/body mismatch are rejected before business actions.
Unknown versions return the supported list, unknown modern RPCs return
method-not-found and HTTP 404. Legacy initialize and tools/call behavior
continue unchanged on the same endpoint. There are no protocol session IDs.

The event list, subscription, refresh, unsubscribe, callback challenge,
encrypted storage and durable signed delivery are the same code as the
legacy OpenAI profile. Switching wire versions for the same authenticated
credential/filter/destination is idempotent, not a second subscription.
A modern metadata-only grant cannot acquire additional permissions.

## Local acceptance

The tests exercise raw 2026-07-28 HTTP JSON wire requests, matching metadata
and headers, version mismatch, malformed and mismatched headers, no mutation
before validation, private scope discovery, actual tool round trip, cross-era
subscription identity, signed callback acceptance, unsubscribe and legacy
regression. The existing local TLS callback fixture validates the actual
request path with a test-only loopback pin. Official v2 SDK interoperability,
specific OpenClaw binary/auth/configuration and public wake latency remain
unverified; real provider deployment is deferred.
