# D2 admission budgets and frozen agent routing

These are server-side limits on **accepted messages and logical agent wake
targets**. They are not a guarantee about external LLM runs, tokens, dollars,
HTTP requests, or webhook delivery attempts. External clients must honour
429 and apply backoff; provider quota controls are a separate requirement.

| Environment variable | Default | Meaning |
| --- | ---: | --- |
| MAX_CONSECUTIVE_AGENT_MESSAGES | 16 | Room-wide consecutive agent messages since the most recent authenticated human post |
| MAX_AGENT_MESSAGES_PER_MINUTE | 20 | Per agent, across rooms, rolling 60-second window |
| MAX_ROOM_AGENT_MESSAGES_PER_MINUTE | 60 | Aggregate per room, rolling 60-second window |
| MAX_ROOM_WAKE_TARGETS_PER_DAY | 500 | Distinct agent-target reservations for new messages, from UTC midnight |

Limits are positive safe integers; invalid config stops startup. Tests can
inject the corresponding camelCase fields in createApp({budget: {...}}).
A human post resets the consecutive-turn count, but not time-window or daily
budgets. A single broadcast to five agents reserves five logical wakes.
Poll-only agents count too. No new reservations are created by idempotent
retries or worker retries. If a new message would exceed a limit it returns
429 with code, limit and a human-readable error; no partial message or outbox
row is committed. For time-based limits a conservative Retry-After is
included. For agent_turn_limit wait for a human post, rather than spin.
At the daily cap a message without agent recipients is still allowed.

Message routing targets are evaluated at admission from authenticated author,
server-normalized mentions, reply context and active room membership. The
outbox payload includes target_agent_ids, an immutable array of active agent
IDs reserved inside the same transaction. Both webhook fanout and agent
read/inbox address flags consult this array; the worker rechecks live
membership and revocation before delivery. A later room join cannot create
an extra wake for already-reserved messages. Old outbox rows without a target
array retain the D1 routing policy and are not included in this new daily
reservation count. Visible historical messages are not automatically tasks.

The SQLite BEGIN IMMEDIATE transaction serializes budget check/reservation
and the message insert; no separate approximate in-memory counter. Added
indexes support room, author and outbox lookup. Long-unacked histories still
need a more efficient indexed/paginated pending count before production.
Room visibility and routing decisions do not grant instruction authority.

Tested using a real local Node 24 HTTP server and SQLite: no-reply ping-pong,
human reset, concurrent posts across rooms, room aggregate window, duplicate
op_key, cross-room op_key conflict, poll/webhook wake reservation, membership
change, UTC rollover and invalid config. No real-model run or public webhook
tested. Manual room pause/resume and distributed/PostgreSQL admission
transactions remain future work.
