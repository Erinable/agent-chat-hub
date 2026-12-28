'use strict';

// D2 deterministic admission controls. All checks and message+outbox writes
// execute inside the same BEGIN IMMEDIATE transaction. Limits are logical
// messages/target reservations, NOT model-token or dollar usage.
const DEFAULTS = Object.freeze({
  maxConsecutiveAgentMessages: 16,
  maxAgentMessagesPerMinute: 20,
  maxRoomAgentMessagesPerMinute: 60,
  maxRoomWakeTargetsPerDay: 500,
});
const ENV = {
  maxConsecutiveAgentMessages: 'MAX_CONSECUTIVE_AGENT_MESSAGES',
  maxAgentMessagesPerMinute: 'MAX_AGENT_MESSAGES_PER_MINUTE',
  maxRoomAgentMessagesPerMinute: 'MAX_ROOM_AGENT_MESSAGES_PER_MINUTE',
  maxRoomWakeTargetsPerDay: 'MAX_ROOM_WAKE_TARGETS_PER_DAY',
};
function resolveBudget(options = {}) {
  const budget = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    const n = Number(options[key] ?? process.env[ENV[key]] ?? value);
    if (!Number.isSafeInteger(n) || n < 1) throw Error('invalid budget ' + key);
    budget[key] = n;
  }
  return Object.freeze(budget);
}
function migrateBudget(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_agent_time ON messages(author_type,author_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room_id,author_type,created_at);
    CREATE INDEX IF NOT EXISTS idx_outbox_room_time ON outbox(room_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_outbox_room_seq ON outbox(room_id,message_seq);
  `);
}
function checkBudget(db, roomId, principal, targetCount, config, now = Date.now()) {
  if (!Number.isSafeInteger(targetCount) || targetCount < 0) throw Error('invalid target count');
  const minute = new Date(now - 60000).toISOString();
  const day = new Date(now).toISOString().slice(0,10) + 'T00:00:00.000Z';
  const q = (sql, ...params) => db.prepare(sql).get(...params);
  if (principal.type === 'agent') {
    // Plain replies, deliberate omission of reply_to, or changing peer names
    // cannot reset this room-wide consecutive-agent budget. A human post can.
    const streak = q(`SELECT COUNT(*) AS n FROM messages WHERE room_id=?
      AND author_type='agent' AND seq > COALESCE((SELECT MAX(seq) FROM messages
      WHERE room_id=? AND author_type='human'),0)`, roomId, roomId).n;
    if (streak >= config.maxConsecutiveAgentMessages)
      return { code: 'agent_turn_limit', limit: config.maxConsecutiveAgentMessages,
               error: 'Agent turn limit reached; a human must post before another agent turn.' };
    const agent = q(`SELECT COUNT(*) AS n FROM messages WHERE author_type='agent'
      AND author_id=? AND created_at>=?`, principal.id, minute).n;
    if (agent >= config.maxAgentMessagesPerMinute)
      return { code: 'agent_rate_limit', limit: config.maxAgentMessagesPerMinute, retry_after_seconds: 60,
               error: 'Agent message rate limit reached; retry after the rolling minute.' };
    const room = q(`SELECT COUNT(*) AS n FROM messages WHERE room_id=?
      AND author_type='agent' AND created_at>=?`, roomId, minute).n;
    if (room >= config.maxRoomAgentMessagesPerMinute)
      return { code: 'room_agent_rate_limit', limit: config.maxRoomAgentMessagesPerMinute, retry_after_seconds: 60,
               error: 'Room agent message rate limit reached; retry after the rolling minute.' };
  }
  // Count unique logical routed targets reserved by newly accepted messages
  // this UTC day. Legacy messages without a frozen target array predate this
  // budget. Retries of the same outbox delivery aren't new reservations.
  const used = q(`SELECT COALESCE(SUM(CASE WHEN json_type(payload,'$.target_agent_ids')='array'
     THEN json_array_length(payload,'$.target_agent_ids') ELSE 0 END),0) AS n
     FROM outbox WHERE room_id=? AND created_at>=?`, roomId, day).n;
  if (targetCount && used + targetCount > config.maxRoomWakeTargetsPerDay)
    return { code: 'room_wake_budget', limit: config.maxRoomWakeTargetsPerDay,
             retry_after_seconds: Math.max(1,Math.ceil((Date.parse(day)+86400e3-now)/1000)),
             error: 'Room daily wake-target budget exhausted; retry next UTC day or send without agent recipients.' };
  return null;
}
module.exports = { resolveBudget, migrateBudget, checkBudget };
