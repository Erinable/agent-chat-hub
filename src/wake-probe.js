'use strict';
// Separate, count-only credential for inexpensive provider-side wake probes.
// Never accepted by normal API authentication. Generation is per-agent, durable
// and strictly increasing for new eligible work, independent of room seq.
const { createHash, randomBytes } = require('node:crypto');
const { frozenTargets, isAgentRecipient } = require('./routing');
const digest = token => createHash('sha256').update(token).digest('hex');

function migrateWakeProbe(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_wake_signals(
      agent_id INTEGER PRIMARY KEY REFERENCES agents(id),
      generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS agent_wake_probes(
      agent_id INTEGER PRIMARY KEY REFERENCES agents(id),
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_members_agent_rooms ON members(member_type,member_id,room_id);
  `);
}

function bumpWake(db, agentId) {
  db.prepare(`INSERT INTO agent_wake_signals(agent_id,generation) VALUES(?,1)
    ON CONFLICT(agent_id) DO UPDATE SET generation=generation+1`).run(agentId);
}

// One read query over only unacked messages in eligible rooms. No per-message
// round trips, no text loaded. D2 frozen targets are authoritative; legacy
// rows use the identical routing predicate as the normal inbox.
function pendingCount(db, agent, roomId = null) {
  const rows = db.prepare(`
    SELECT m.author_type,m.author_id,m.reply_to_seq,m.mentions,
      (SELECT payload FROM outbox o WHERE o.room_id=m.room_id AND o.message_seq=m.seq LIMIT 1) AS payload,
      reply.author_type AS reply_type,reply.author_id AS reply_id
    FROM members mem JOIN rooms r ON r.id=mem.room_id
    LEFT JOIN read_cursors c ON c.room_id=r.id AND c.member_type='agent' AND c.member_id=mem.member_id
    JOIN messages m ON m.room_id=r.id AND m.seq>COALESCE(c.last_acked_seq,0)
    LEFT JOIN messages reply ON reply.room_id=m.room_id AND reply.seq=m.reply_to_seq
    WHERE mem.member_type='agent' AND mem.member_id=?
      AND r.paused_at IS NULL AND (? IS NULL OR r.id=?)
  `).all(agent.id,roomId,roomId);
  let count=0;
  for(const row of rows) {
    const frozen=frozenTargets(row.payload);
    if(frozen===null ? isAgentRecipient(row,agent,{author_type:row.reply_type,author_id:row.reply_id}) :
        frozen.includes(agent.id)) count++;
  }
  return count;
}

function rotateProbe(db, agentId, now) {
  const token='wkp_'+randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO agent_wake_probes(agent_id,token_hash,created_at) VALUES(?,?,?)
    ON CONFLICT(agent_id) DO UPDATE SET token_hash=excluded.token_hash,created_at=excluded.created_at`)
    .run(agentId,digest(token),now);
  // A replaced/new hook may need to pick up pre-existing backlog.
  bumpWake(db,agentId);
  return token;
}

function revokeProbe(db, agentId) {
  db.prepare('DELETE FROM agent_wake_probes WHERE agent_id=?').run(agentId);
}

function readProbeState(db, authorization) {
  const match=/^Bearer (wkp_[A-Za-z0-9_-]{43})$/.exec(authorization||'');
  if(!match)return null;
  // A consistent read snapshot, not BEGIN IMMEDIATE: probes never write.
  db.exec('BEGIN');
  try {
    const agent=db.prepare(`SELECT a.id,a.owner_id,a.revoked_at,COALESCE(s.generation,0) generation
      FROM agent_wake_probes p JOIN agents a ON a.id=p.agent_id
      LEFT JOIN agent_wake_signals s ON s.agent_id=a.id
      WHERE p.token_hash=? AND a.revoked_at IS NULL`).get(digest(match[1]));
    const result=agent ? {agentId:agent.id,snapshot:{pending_count:pendingCount(db,agent),generation:agent.generation}} : null;
    db.exec('COMMIT');return result;
  }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}
}
function readProbe(db,authorization){return readProbeState(db,authorization)?.snapshot??null;}
module.exports={migrateWakeProbe,bumpWake,pendingCount,rotateProbe,revokeProbe,readProbe,readProbeState};
