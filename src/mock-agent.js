'use strict';
/** HTTP mock agent: port of Dot's dot-delivery/mock-agent.ts adapted to this
 * repo's API shape (nested author {type,id,...}, mentions "agent:<id>").
 * No model/API usage. Only explicit fixture messages initiate one controlled
 * agent-to-agent hop: owner sends "E2E:handoff" mentioning A -> A replies
 * "E2E:from-A" mentioning B -> B replies "E2E:B-complete". Every other agent
 * message is ignored; owner messages directed at this agent get a generic ack
 * reply. ACK is sent after the reply commits; a stable op_key makes a
 * lost-ack retry idempotent.
 *
 * CLI (two sessions, credentials from the host API, never production):
 *   API_BASE=http://127.0.0.1:8787 AGENT_ID=<A> OWNER_ID=<owner> \
 *   AGENT_TOKEN=<A token> PEER_ID=<B> AGENT_ROLE=A node src/mock-agent.js
 * ONCE=1 for a single poll; POLL_MS overrides the 1000ms interval.
 */
const { createHash } = require('node:crypto');

function key(id, room, seq) {
  return 'mock-' + createHash('sha256').update(JSON.stringify([id, room, seq])).digest('hex');
}

function createMock(c, fetcher = fetch) {
  const agentId = Number(c.agentId), ownerId = Number(c.ownerId);
  const peerId = c.peerId === undefined ? undefined : Number(c.peerId);
  async function api(path, body) {
    const r = await fetcher(c.base.replace(/\/$/, '') + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + c.token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw Error('HTTP ' + r.status + ' ' + path);
    return r.json();
  }
  let busy = false;
  return async function tick() {
    if (busy) return 0;
    busy = true;
    try {
      const inbox = await api('/api/inbox');
      let replies = 0;
      for (const room of inbox.rooms) {
        if (room.paused_at) continue;
        let ack = room.last_acked_seq;
        const prefix = '/api/rooms/' + encodeURIComponent(room.room_id);
        while (ack < room.last_seq) {
          const { messages, paused_at } = await api(prefix + '/messages?after=' + ack + '&limit=50');
          if (paused_at) break;
          if (!messages.length) throw Error('inbox reports unread but read returned no messages');
          for (const m of messages) {
            if (m.seq <= ack) continue;
            if (!Number.isSafeInteger(m.seq)) throw Error('invalid sequence');
            const ids = Array.isArray(m.mentions) ? m.mentions : [];
            const owner = m.author?.type === 'human' && m.author?.id === ownerId;
            // A read is visibility, not an obligation to respond. The host
            // computes routing with the same predicate as webhook fanout.
            if (typeof m.addressed_to_me !== 'boolean') throw Error('missing server routing decision');
            const directed = m.addressed_to_me;
            let response;
            let notify = [];
            if (owner && directed) {
              if (c.role === 'A' && peerId !== undefined && m.text === 'E2E:handoff') {
                response = 'E2E:from-A'; notify = ['agent:' + peerId];
              } else {
                response = 'mock ' + (c.role ?? agentId) + ' received seq ' + m.seq;
              }
            } else if (c.role === 'B' && peerId === m.author?.id && m.author?.type === 'agent' &&
                       directed && ids.includes('agent:' + agentId) && m.text === 'E2E:from-A') {
              response = 'E2E:B-complete';
            }
            if (response !== undefined) {
              const result = await api(prefix + '/messages', {
                text: response, reply_to: m.seq, mentions: notify,
                op_key: key(agentId, room.room_id, m.seq),
              });
              if (!result.deduplicated) replies++;
            }
            // ACK only after response committed. If ACK fails, rerun sends same op_key.
            await api(prefix + '/ack', { seq: m.seq });
            ack = m.seq;
          }
          if (messages.every(m => m.seq <= room.last_acked_seq)) throw Error('no progress');
        }
      }
      return replies;
    } finally { busy = false; }
  };
}

if (require.main === module) {
  const env = process.env;
  for (const k of ['AGENT_ID', 'AGENT_TOKEN', 'OWNER_ID']) if (!env[k]) throw Error('missing ' + k);
  const tick = createMock({
    base: env.API_BASE ?? 'http://127.0.0.1:8787',
    agentId: env.AGENT_ID, token: env.AGENT_TOKEN, ownerId: env.OWNER_ID,
    peerId: env.PEER_ID,
    role: env.AGENT_ROLE === 'A' || env.AGENT_ROLE === 'B' ? env.AGENT_ROLE : undefined,
  });
  const period = Number(env.POLL_MS ?? 1000);
  if (!Number.isFinite(period) || period < 100) throw Error('invalid POLL_MS');
  let stop = false;
  process.on('SIGTERM', () => stop = true);
  process.on('SIGINT', () => stop = true);
  (async () => {
    do {
      try {
        console.log(JSON.stringify({ event: 'tick', replies: await tick() }));
      } catch (e) {
        console.error(JSON.stringify({ event: 'error', type: e instanceof Error ? e.name : 'unknown' }));
        if (env.ONCE === '1') process.exitCode = 1;
      }
      if (env.ONCE === '1' || stop) break;
      await new Promise(r => setTimeout(r, period));
    } while (!stop);
  })();
}

module.exports = { createMock };
