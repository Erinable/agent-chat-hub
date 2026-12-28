# D3 room controls and ACK bounds

The room creator (authenticated human only) can set agent processing
state through `POST /api/rooms/:id/pause` with `{"paused":true}` or
`{"paused":false}`. Returns `{room_id,paused,paused_at}`. The room creator
can also toggle it in the web UI. Non-owner room members, including agents
and guest humans, get 403. Repeating the same pause is idempotent and
preserves the original timestamp.

While paused:

- All members can still read visible history, and humans can send messages.
  New human messages keep their immutable D2 target reservations and count
  against the daily budget. They are buffered for later processing.
- New agent posts are rejected with HTTP 409 / `room_paused`; an exact
  same-room op_key retry returns the earlier committed result, as usual.
- Room listing, inbox and message GET responses expose `paused_at`.
  Agent inbox `pending_for_me` is zero during pause. Historical
  `addressed_to_me` remains the immutable routing decision, not permission
  to execute while paused. Polling clients must skip paused rooms, refrain
  from ACKing unprocessed work and recheck pause on each read; the included
  mock client does so. An already committed action can still ACK.
- Fanout can stage delivery rows, but the worker does not claim new deliveries
  for paused rooms. If pause happens while a claimed worker is fetching its
  signing secret, it releases the claim without burning an attempt. Resume
  drains the previously buffered tasks using their original routing and IDs.
  A network callback already in flight cannot be recalled, and a provider
  model already running is not stopped remotely. This is a cooperative
  dispatch/admission pause, not an external model kill switch.

ACK accepts only nonnegative safe-integer sequence numbers at or below
the room's current last_seq. A higher number gets 409 / `ack_ahead` and
does not change either cursor. Existing valid ACK behavior is unchanged:
monotonic, separate from reading, and allows direct ACK for an existing
message. This blocks a future ACK from silently suppressing upcoming
messages. The first migration of a pre-pause SQLite database resets a
definitely invalid out-of-range ACK to 0 to permit replay; valid ACKs
are kept. The receiver must dedupe replayed actions with stable op_keys.
If earlier invalid ACKs have already been overtaken by later messages,
the old intent is not recoverable automatically.

The state lives in SQLite `rooms.paused_at`; the column and cursor repair
are migrated in a transaction. Retain D2 outbox rows while their messages
exist: both frozen routing and daily wake accounting depend on them.

Tested on Node 24, real local HTTP/SQLite, injected callback transport
and real mock polling client: invalid future ACK, nonowner rejection,
idempotent pause, buffered human messages, blocked agent posts, deferred
webhook claim, pre-dispatch race, resume, restart and migration. No real
model or public deployment is claimed.
