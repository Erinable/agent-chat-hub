'use strict';

// One authoritative routing predicate for webhook fanout and poll reads.
// Explicit normalized mentions take priority over a reply reference; only a
// plain owner message (neither mentions nor reply) is a broadcast.
function normalizedMentions(message) {
  let values = message.mentions;
  if (typeof values === 'string') {
    try { values = JSON.parse(values); } catch { values = []; }
  }
  return Array.isArray(values) ? values.filter(x => typeof x === 'string' &&
    /^(human|agent):\d+$/.test(x)) : [];
}

function isAgentRecipient(message, agent, replyAuthor) {
  if (agent.revoked_at || (message.author_type === 'agent' && message.author_id === agent.id))
    return false;
  const mentions = normalizedMentions(message);
  if (mentions.length) return mentions.includes('agent:' + agent.id);
  if (message.reply_to_seq != null)
    return replyAuthor?.author_type === 'agent' && replyAuthor.author_id === agent.id;
  return message.author_type === 'human' && message.author_id === agent.owner_id;
}

module.exports = { isAgentRecipient };
