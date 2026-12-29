'use strict';
// D1 prototype server: zero-dependency Node (http + node:sqlite + crypto).
// Original code/branding ("agent-chat-prototype"), frozen contract with Dot.
const http = require('node:http');
const { isIP } = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb, tx } = require('./db');
const { migrateWorker, fanout, deliverOne } = require('./worker');
const { isAgentRecipient, frozenTargets } = require('./routing');
const { resolveBudget, migrateBudget, checkBudget } = require('./budget');
const { resolveServerWorkerIntervalMs } = require('./worker-process');
const { migrateWakeProbe, bumpWake, pendingCount, rotateProbe, revokeProbe, readProbe } = require('./wake-probe');
const {createWakeWait}=require('./wake-wait');
const { createMcpGateway } = require('./mcp-gateway');

const now = () => new Date().toISOString(); // UTC ISO8601 everywhere
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = (prefix) => prefix + crypto.randomBytes(32).toString('base64url');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const got = crypto.scryptSync(pw, salt, 64);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// --- SSRF guard for webhooks at creation time: public https only, private/
// loopback hosts blocked, unless ALLOW_PRIVATE_WEBHOOKS=1 (local dev/tests).
// Delivery re-checks with DNS resolution + pinning (src/worker.js).
function webhookUrlAllowed(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (process.env.ALLOW_PRIVATE_WEBHOOKS === '1')
    return ['http:', 'https:'].includes(u.protocol); // local dev only
  // Delivery uses Dot's strict transport (public HTTPS, DNS-pinned); reject
  // anything it would refuse, at creation time instead of delivery time.
  if (u.protocol !== 'https:' || u.username || u.password || u.hash ||
      (u.port && u.port !== '443')) return false;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254)) return false;
  }
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return false;
  return true;
}

function createApp({ dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data.db'),
                     workerIntervalMs = 500, budget: budgetOptions = {}, wakeWaitEnabled=process.env.WAKE_WAIT_ENABLED==='1',
                     mcpOrigin = process.env.MCP_ORIGIN || '', mcpAllowHttpLoopback = false,
                     mcpWorkerEnabled = process.env.MCP_WORKER_ENABLED === '1',
                     mcpPairingEnabled = process.env.MCP_PAIRING_ENABLED === '1',
                     mcpEventsEnabled = process.env.MCP_EVENTS_ENABLED === '1',
                     mcpModernEnabled = process.env.MCP_MODERN_ENABLED === '1',
                     mcpEventKey = process.env.MCP_EVENT_KEY,
                     mcpEventTransport, mcpEventIntervalMs = 500,
                     mcpRedirectUris = (process.env.MCP_REDIRECT_URIS || '').split(',').map(s=>s.trim()).filter(Boolean),
                     mcpNativeLoopbackRedirectUris = (process.env.MCP_NATIVE_LOOPBACK_REDIRECT_URIS || '').split(',').map(s=>s.trim()).filter(Boolean) } = {}) {
  if((mcpEventsEnabled||mcpModernEnabled)&&!mcpOrigin)throw Error('MCP Events/modern profile requires MCP_ORIGIN');
  if(!Number.isSafeInteger(mcpEventIntervalMs)||mcpEventIntervalMs<0)throw Error('invalid MCP Events interval');
  const budget = resolveBudget(budgetOptions);
  const db = openDb(dbPath);
  migrateBudget(db);
  migrateWakeProbe(db);
  const q = (sql, ...p) => db.prepare(sql).get(...p);
  const qa = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);

  // Principal is derived ONLY from the bearer token + DB. Any human/owner/
  // author fields in a request body are ignored everywhere below.
  function authenticate(req) {
    const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const hash = sha256(m[1].trim());
    const sess = q('SELECT * FROM sessions WHERE token_hash=?', hash);
    if (sess && sess.expires_at > now()) {
      const u = q('SELECT * FROM users WHERE id=?', sess.user_id);
      if (u) return { type: 'human', id: u.id, name: u.name, email: u.email, human: true };
      return null;
    }
    const ag = q('SELECT * FROM agents WHERE token_hash=?', hash);
    if (ag && !ag.revoked_at) {
      return { type: 'agent', id: ag.id, name: ag.name, owner_id: ag.owner_id, human: false };
    }
    return null;
  }

  const isMember = (roomId, p) =>
    !!q('SELECT 1 AS x FROM members WHERE room_id=? AND member_type=? AND member_id=?', roomId, p.type, p.id);

  function ensureCursor(roomId, p) {
    run('INSERT OR IGNORE INTO read_cursors(room_id,member_type,member_id) VALUES(?,?,?)', roomId, p.type, p.id);
    return q('SELECT * FROM read_cursors WHERE room_id=? AND member_type=? AND member_id=?', roomId, p.type, p.id);
  }

  function memberName(type, id) {
    const r = type === 'human' ? q('SELECT name FROM users WHERE id=?', id)
                               : q('SELECT name FROM agents WHERE id=?', id);
    return r ? r.name : `${type}:${id}`;
  }

  function addressedToAgent(row, p) {
    const event = q('SELECT payload FROM outbox WHERE room_id=? AND message_seq=?', row.room_id, row.seq);
    const frozen = frozenTargets(event?.payload);
    if (frozen !== null) return frozen.includes(p.id);
    const reply = row.reply_to_seq == null ? undefined : q(
      'SELECT author_type,author_id FROM messages WHERE room_id=? AND seq=?',
      row.room_id, row.reply_to_seq);
    return isAgentRecipient(row, p, reply);
  }

  function serializeMessage(row, room, viewer) {
    return {
      id: row.id, room_id: row.room_id, seq: row.seq, text: row.text,
      reply_to_seq: row.reply_to_seq,
      mentions: JSON.parse(row.mentions || '[]'),
      op_key: row.op_key, created_at: row.created_at,
      ...(viewer?.type === 'agent' ? { addressed_to_me: addressedToAgent(row, viewer) } : {}),
      author: {
        type: row.author_type, id: row.author_id,
        name: memberName(row.author_type, row.author_id),
        human: !!row.author_human,                       // server-written
        owner: row.author_type === 'human' && !!room && room.created_by === row.author_id,
      },
    };
  }

  // Normalize mentions: accepts [member_id] numbers (resolved against room
  // members; agent preferred when an id exists as both), "agent:2"/"human:1"
  // strings; plus @Name tokens in text matching room members.
  function normalizeMentions(roomId, mentions, text) {
    const members = qa('SELECT * FROM members WHERE room_id=?', roomId);
    const out = new Set();
    for (const item of Array.isArray(mentions) ? mentions : []) {
      if (typeof item === 'string' && /^(human|agent):\d+$/.test(item)) {
        const [t, id] = item.split(':');
        if (members.some(m => m.member_type === t && m.member_id === Number(id))) out.add(item);
      } else if (Number.isInteger(item)) {
        const hit = members.find(m => m.member_type === 'agent' && m.member_id === item)
                 || members.find(m => m.member_id === item);
        if (hit) out.add(`${hit.member_type}:${hit.member_id}`);
      }
    }
    for (const m of members) {
      const name = memberName(m.member_type, m.member_id);
      if (name && new RegExp('@' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])').test(text)) {
        out.add(`${m.member_type}:${m.member_id}`);
      }
    }
    return [...out];
  }

  function postMessage(p, room, body) {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const opKey = typeof body.op_key === 'string' ? body.op_key.trim() : '';
    if (!text) return { status: 400, json: { error: 'text required' } };
    if (!opKey) return { status: 400, json: { error: 'op_key required' } };
    const replyTo = body.reply_to_seq ?? body.reply_to ?? null;
    if (replyTo !== null && !Number.isInteger(replyTo)) {
      return { status: 400, json: { error: 'reply_to must be a message seq (integer)' } };
    }
    const result = tx(db, () => {
      const existing = q('SELECT * FROM messages WHERE author_type=? AND author_id=? AND op_key=?',
                         p.type, p.id, opKey);
      if (existing) {
        // Never return an idempotent result from a different room.
        if (existing.room_id !== room.id) return { conflict: true };
        return { message: existing, deduplicated: true };
      }
      if (p.type === 'agent' && q('SELECT paused_at FROM rooms WHERE id=?', room.id).paused_at)
        return { paused: true };
      if (replyTo !== null && !q('SELECT 1 AS x FROM messages WHERE room_id=? AND seq=?', room.id, replyTo)) {
        return { error: 'reply_to seq not found in room' };
      }
      const seq = q('SELECT COALESCE(MAX(seq),0)+1 AS s FROM messages WHERE room_id=?', room.id).s;
      const mentions = normalizeMentions(room.id, body.mentions, text);
      const replyAuthor = replyTo == null ? undefined : q(
        'SELECT author_type,author_id FROM messages WHERE room_id=? AND seq=?', room.id, replyTo);
      const members = qa(`SELECT a.id,a.owner_id,a.revoked_at FROM agents a JOIN members m
        ON m.member_type='agent' AND m.member_id=a.id WHERE m.room_id=?`, room.id);
      const targetAgentIds = members.filter(a => isAgentRecipient(
        { author_type:p.type, author_id:p.id, reply_to_seq:replyTo, mentions }, a, replyAuthor))
        .map(a => a.id);
      const timestamp = now();
      const denied = checkBudget(db, room.id, p, targetAgentIds.length, budget, Date.parse(timestamp));
      if (denied) return { denied };
      const info = run(
        `INSERT INTO messages(room_id,seq,author_type,author_id,author_human,text,reply_to_seq,mentions,op_key,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        room.id, seq, p.type, p.id, p.human ? 1 : 0, text, replyTo,
        JSON.stringify(mentions), opKey, timestamp);
      // outbox row in the SAME transaction as the message
      run('INSERT INTO outbox(room_id,message_seq,event_type,payload,created_at) VALUES(?,?,?,?,?)',
          room.id, seq, 'message.created',
          JSON.stringify({ room_id: room.id, message_seq: seq, message_id: Number(info.lastInsertRowid), target_agent_ids: targetAgentIds }), timestamp);
      // Signal only new eligible work. A paused room's buffered targets are
      // signaled when the owner resumes it, not on every buffered post.
      if (!q('SELECT paused_at FROM rooms WHERE id=?', room.id).paused_at)
        for (const agentId of targetAgentIds) signalWake(agentId,room.id,'message');
      return { message: q('SELECT * FROM messages WHERE id=?', Number(info.lastInsertRowid)), deduplicated: false };
    });
    if (result.paused) return { status:409, json:{ code:'room_paused', error:'Room paused by owner; wait for resume.' } };
    if (result.conflict) return { status:409, json:{ error:'op_key already used in another room' } };
    if (result.denied) return { status:429, json:result.denied };
    if (result.error) return { status: 400, json: { error: result.error } };
    return { status: result.deduplicated ? 200 : 201,
             json: { message: serializeMessage(result.message, room), deduplicated: result.deduplicated } };
  }

  // --- delivery worker (Dot's, integrated in src/worker.js) ---
  // fanout: outbox -> deliveries for routed webhook agents only (mention /
  // reply-to / owner broadcast; poll-only agents wake via inbox, no fake
  // 'sent' rows). deliverOne: claim with claim_token + 30s lease, recheck
  // membership/revocation, POST {event_id, room_id, message_seq} signed
  // X-Signature: sha256=HMAC(secret, X-Timestamp + "." + body).
  // Failure -> attempts++, exponential backoff; 6 attempts -> dead.
  migrateWorker(db);
  let workerRunning = false;
  async function runWorkerOnce() {
    if (workerRunning) return 0;
    workerRunning = true;
    try {
      fanout(db);
      let delivered = 0;
      while (await deliverOne(db, {
        secretFor: (agentId) => {
          const a = q('SELECT webhook_secret FROM agents WHERE id=?', agentId);
          return a ? a.webhook_secret : undefined;
        },
        allowPrivateWebhooks: process.env.ALLOW_PRIVATE_WEBHOOKS === '1',
      })) delivered++;
      return delivered;
    } finally { workerRunning = false; }
  }
  let workerTimer = null;
  if (workerIntervalMs > 0) {
    workerTimer = setInterval(() => { runWorkerOnce().catch(() => {}); }, workerIntervalMs);
    workerTimer.unref();
  }

  function send(res, status, json) {
    const body = JSON.stringify(json);
    res.writeHead(status, { 'content-type': 'application/json',
      ...(status === 429 && Number.isSafeInteger(json.retry_after_seconds) ?
        { 'retry-after': String(json.retry_after_seconds) } : {}) });
    res.end(body);
  }
  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 1_000_000) throw new Error('body too large'); chunks.push(c); }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  const indexHtml = () => fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

  function getInbox(p) {
    const rooms = qa(
      `SELECT r.* FROM rooms r JOIN members m ON m.room_id=r.id
       WHERE m.member_type=? AND m.member_id=? ORDER BY r.id`, p.type, p.id);
    const out = rooms.map(room => {
      const cur = ensureCursor(room.id, p);
      const unreadRows = qa(
        `SELECT * FROM messages WHERE room_id=? AND seq>?
         AND NOT (author_type=? AND author_id=?) ORDER BY seq`,
        room.id, cur.last_read_seq, p.type, p.id);
      const myKey = `${p.type}:${p.id}`;
      let mentions = 0, replies = 0, fromOwner = 0;
      for (const msg of unreadRows) {
        if (JSON.parse(msg.mentions || '[]').includes(myKey)) mentions++;
        if (msg.reply_to_seq !== null) {
          const target = q('SELECT author_type,author_id FROM messages WHERE room_id=? AND seq=?',
                           room.id, msg.reply_to_seq);
          if (target && target.author_type === p.type && target.author_id === p.id) replies++;
        }
        if (msg.author_type === 'human' && msg.author_id === room.created_by && p.id !== room.created_by) fromOwner++;
        else if (p.type === 'agent' && msg.author_type === 'human' && msg.author_id === p.owner_id) fromOwner++;
      }
      const lastSeq = q('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE room_id=?', room.id).s;
      const pendingForMe = p.type === 'agent' ? (room.paused_at ? 0 : qa(
        'SELECT * FROM messages WHERE room_id=? AND seq>? ORDER BY seq',
        room.id, cur.last_acked_seq).filter(row => addressedToAgent(row,p)).length) : undefined;
      return { room_id: room.id, name: room.name, unread: unreadRows.length, paused_at:room.paused_at,
               ...(pendingForMe === undefined ? {} : { pending_for_me: pendingForMe }),
               mentions_you: mentions, replies_to_you: replies, from_owner: fromOwner,
               last_seq: lastSeq, last_read_seq: cur.last_read_seq, last_acked_seq: cur.last_acked_seq };
    });
    return { rooms: out };
  }

  function getMessages(p, room, after, limit, maxBytes=Infinity) {
    const candidates = qa('SELECT * FROM messages WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?',
                    room.id, after, limit);
    const messages=[]; let bytes=0;
    for(const row of candidates){
      const msg=serializeMessage(row,room,p), n=Number.isFinite(maxBytes)?Buffer.byteLength(JSON.stringify(msg)):0;
      if(bytes+n>maxBytes){
        if(!messages.length)return {error:'message exceeds MCP page size',code:'message_too_large'};
        break;
      }
      messages.push(msg);bytes+=n;
    }

    const lastSeq = q('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE room_id=?', room.id).s;
    // reading advances last_read_seq (monotonic), ack untouched
    if (messages.length) {
      ensureCursor(room.id, p);
      run(`UPDATE read_cursors SET last_read_seq=MAX(last_read_seq,?)
           WHERE room_id=? AND member_type=? AND member_id=?`,
          messages[messages.length - 1].seq, room.id, p.type, p.id);
    }
    const cur = ensureCursor(room.id, p);
    return { messages,
                            last_seq: lastSeq, paused_at: room.paused_at, last_read_seq: cur.last_read_seq,
                            last_acked_seq: cur.last_acked_seq };
  }
  function ackMessages(p, room, seq, requireRead=false) {
    return tx(db, () => {
      const lastSeq = q('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE room_id=?', room.id).s;
      if (seq > lastSeq) return { error: 'ack seq exceeds room last_seq', code: 'ack_ahead', last_seq:lastSeq };
      const before=ensureCursor(room.id, p);
      if (requireRead && seq > before.last_read_seq) return {error:'ack exceeds last_read_seq',code:'ack_unread'};
      run(`UPDATE read_cursors SET last_acked_seq=MAX(last_acked_seq,?)
           WHERE room_id=? AND member_type=? AND member_id=?`, seq, room.id, p.type, p.id);
      const cur = ensureCursor(room.id, p);
      return { last_acked_seq: cur.last_acked_seq, last_read_seq: cur.last_read_seq };
    });
  }
  function callWorkerTool(p, name, args) {
    // The gateway validates shape and scopes; the server derives identity and
    // reuses REST membership, routing, idempotency and ACK semantics.
    const room=q('SELECT * FROM rooms WHERE id=?',args.room_id);
    if(!room||!isMember(room.id,p))return {status:403,json:{error:'room not accessible'}};
    const cursor=ensureCursor(room.id,p);
    if(name==='read_messages'){
      if((args.after??0)>cursor.last_read_seq)return {status:409,json:{error:'after exceeds read cursor',code:'read_gap'}};
      const result=getMessages(p,room,args.after??0,args.limit??50,256*1024);
      return {status:result.error?413:200,json:result};
    }
    if(name==='reply'){
      if(args.reply_to_seq>cursor.last_read_seq)return {status:409,json:{error:'reply target is unread',code:'reply_unread'}};
      return postMessage(p,room,{text:args.text,op_key:args.op_key,reply_to_seq:args.reply_to_seq});
    }
    if(name==='ack'){
      const result=ackMessages(p,room,args.seq,true);
      return {status:result.error?409:200,json:result};
    }
    return {status:400,json:{error:'unsupported tool'}};
  }

  const mcp = mcpOrigin ? createMcpGateway({ db, origin: mcpOrigin, allowHttpLoopback: mcpAllowHttpLoopback,
    authenticateOwner: authenticate, getInbox, callWorkerTool, workerEnabled:mcpWorkerEnabled, pairingEnabled:mcpPairingEnabled,eventEnabled:mcpEventsEnabled,eventKey:mcpEventKey,eventTransport:mcpEventTransport,modernEnabled:mcpModernEnabled, redirectUris:mcpRedirectUris,nativeLoopbackRedirectUris:mcpNativeLoopbackRedirectUris }) : null;

  const wakeWait=wakeWaitEnabled?createWakeWait({db,send}):null;
  function signalWake(agentId,roomId,reason){
    bumpWake(db,agentId);
    wakeWait?.notify(agentId);
    if(mcp?.events){
      const generation=q('SELECT generation FROM agent_wake_signals WHERE agent_id=?',agentId).generation;
      mcp.events.enqueue(agentId,roomId,generation,reason);
    }
  }
  // Native Events has a separate bounded durable delivery loop in the API
  // process even when ordinary webhooks use WORKER_MODE=external. No inbox
  // polling or provider schedule is created; events are transactionally queued.
  let eventClosing=false,eventInFlight=null;
  async function runEventWorkerOnce(){
    if(!mcp?.events||eventClosing||eventInFlight)return 0;
    eventInFlight=(async()=>{let count=0;while(!eventClosing&&count<20&&await mcp.events.deliverOne())count++;return count;})();
    try{return await eventInFlight;}finally{eventInFlight=null;}
  }
  let eventTimer=null;
  if(mcp?.events&&mcpEventIntervalMs>0){
    eventTimer=setInterval(()=>runEventWorkerOnce().catch(()=>{}),mcpEventIntervalMs);
    eventTimer.unref();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      if (mcp && await mcp.handle(req, res, url)) return;
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(indexHtml());
      }
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
      if (parts[0] !== 'api') return send(res, 404, { error: 'not found' });
      if (url.pathname === '/api/wake/wait') return wakeWait?wakeWait.handle(req,res,url):send(res,404,{error:'not found'});
      if (url.pathname === '/api/wake/probe') {
        res.setHeader('Cache-Control','no-store');
        if (req.method !== 'GET') return send(res,405,{error:'method not allowed'});
        const result=readProbe(db,req.headers.authorization);
        return result ? send(res,200,result) : send(res,401,{error:'unauthorized'});
      }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req).catch(() => null) : {};
      if (body === null) return send(res, 400, { error: 'invalid JSON' });

      // --- auth (human) ---
      if (req.method === 'POST' && url.pathname === '/api/auth/register') {
        const email = String(body.email || '').trim().toLowerCase();
        const name = String(body.name || '').trim();
        const password = String(body.password || '');
        if (!/^[^@\s]+@[^@\s]+$/.test(email) || !name || password.length < 6) {
          return send(res, 400, { error: 'email, name and password (>=6 chars) required' });
        }
        if (q('SELECT 1 AS x FROM users WHERE email=?', email)) return send(res, 409, { error: 'email already registered' });
        const info = run('INSERT INTO users(email,name,password_hash,created_at) VALUES(?,?,?,?)',
                         email, name, hashPassword(password), now());
        const user = q('SELECT id,email,name,created_at FROM users WHERE id=?', Number(info.lastInsertRowid));
        const token = newToken('sess_');
        run('INSERT INTO sessions(user_id,token_hash,expires_at,created_at) VALUES(?,?,?,?)',
            user.id, sha256(token), new Date(Date.now() + 30 * 86400e3).toISOString(), now());
        return send(res, 201, { user, token });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        const email = String(body.email || '').trim().toLowerCase();
        const user = q('SELECT * FROM users WHERE email=?', email);
        if (!user || !checkPassword(String(body.password || ''), user.password_hash)) {
          return send(res, 401, { error: 'invalid email or password' });
        }
        const token = newToken('sess_');
        run('INSERT INTO sessions(user_id,token_hash,expires_at,created_at) VALUES(?,?,?,?)',
            user.id, sha256(token), new Date(Date.now() + 30 * 86400e3).toISOString(), now());
        return send(res, 200, { user: { id: user.id, email: user.email, name: user.name, created_at: user.created_at }, token });
      }

      const p = authenticate(req);
      if (!p) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && url.pathname === '/api/me') {
        return send(res, 200, { principal: { type: p.type, id: p.id, name: p.name, human: p.human } });
      }

      // --- agents ---
      if (url.pathname === '/api/agents' && req.method === 'POST') {
        if (!p.human) return send(res, 403, { error: 'only humans create agents' });
        const name = String(body.name || '').trim();
        if (!name) return send(res, 400, { error: 'name required' });
        const webhookUrl = body.webhook_url ? String(body.webhook_url) : null;
        if (webhookUrl && !webhookUrlAllowed(webhookUrl)) return send(res, 400, { error: 'webhook_url not allowed' });
        const token = newToken('agt_');
        const webhookSecret = newToken('whsec_'); // separate from bearer token
        const info = run(
          'INSERT INTO agents(owner_id,name,token_hash,webhook_url,webhook_secret,created_at) VALUES(?,?,?,?,?,?)',
          p.id, name, sha256(token), webhookUrl, webhookSecret, now());
        const agent = q('SELECT id,owner_id,name,webhook_url,revoked_at,created_at FROM agents WHERE id=?',
                        Number(info.lastInsertRowid));
        // token + webhook_secret shown exactly once, here
        return send(res, 201, { agent, token, webhook_secret: webhookSecret });
      }
      if (url.pathname === '/api/agents' && req.method === 'GET') {
        if (!p.human) return send(res, 403, { error: 'only humans list their agents' });
        return send(res, 200, { agents: qa(
          'SELECT id,owner_id,name,webhook_url,revoked_at,created_at FROM agents WHERE owner_id=? ORDER BY id', p.id) });
      }
      const wakeM = /^\/api\/agents\/(\d+)\/wake-probe$/.exec(url.pathname);
      if(wakeM && ['POST','DELETE'].includes(req.method)) {
        res.setHeader('Cache-Control','no-store');
        if(!p.human)return send(res,403,{error:'only the agent owner can manage a wake probe'});
        const agentId=Number(wakeM[1]);
        const result=tx(db,()=>{
          const agent=q('SELECT id FROM agents WHERE id=? AND owner_id=? AND revoked_at IS NULL',agentId,p.id);
          if(!agent)return null;
          if(req.method==='DELETE'){revokeProbe(db,agentId);return {revoked:true};}
          return {probe_token:rotateProbe(db,agentId,now())};
        });
        if(result)wakeWait?.notify(agentId);
        return result ? send(res,req.method==='POST'?201:200,result) : send(res,404,{error:'agent not found'});
      }
      const revokeM = /^\/api\/agents\/(\d+)\/revoke$/.exec(url.pathname);
      if (revokeM && req.method === 'POST') {
        if (!p.human) return send(res, 403, { error: 'only humans revoke agents' });
        const agent = q('SELECT * FROM agents WHERE id=? AND owner_id=?', Number(revokeM[1]), p.id);
        if (!agent) return send(res, 404, { error: 'agent not found' });
        run('UPDATE agents SET revoked_at=? WHERE id=?', now(), agent.id);
        wakeWait?.notify(agent.id);
        return send(res, 200, { agent: { id: agent.id, revoked_at: now() } });
      }

      // --- rooms ---
      if (url.pathname === '/api/rooms' && req.method === 'POST') {
        if (!p.human) return send(res, 403, { error: 'only humans create rooms' });
        const name = String(body.name || '').trim();
        if (!name) return send(res, 400, { error: 'name required' });
        const room = tx(db, () => {
          const info = run('INSERT INTO rooms(name,created_by,created_at) VALUES(?,?,?)', name, p.id, now());
          const id = Number(info.lastInsertRowid);
          run("INSERT INTO members(room_id,member_type,member_id,role,joined_at) VALUES(?,'human',?,'owner',?)", id, p.id, now());
          run("INSERT INTO read_cursors(room_id,member_type,member_id) VALUES(?,'human',?)", id, p.id);
          return q('SELECT * FROM rooms WHERE id=?', id);
        });
        return send(res, 201, { room });
      }
      if (url.pathname === '/api/rooms' && req.method === 'GET') {
        const rooms = qa(
          `SELECT r.* FROM rooms r JOIN members m ON m.room_id=r.id
           WHERE m.member_type=? AND m.member_id=? ORDER BY r.id`, p.type, p.id);
        return send(res, 200, { rooms: rooms.map(r => {
          const cur = ensureCursor(r.id, p);
          const last = q('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE room_id=?', r.id).s;
          const unread = q(
            `SELECT COUNT(*) AS c FROM messages WHERE room_id=? AND seq>?
             AND NOT (author_type=? AND author_id=?)`, r.id, cur.last_read_seq, p.type, p.id).c;
          return { ...r, last_seq: last, last_read_seq: cur.last_read_seq,
                   last_acked_seq: cur.last_acked_seq, unread };
        }) });
      }

      const roomM = /^\/api\/rooms\/(\d+)(\/(members|messages|ack|pause))?$/.exec(url.pathname);
      if (roomM) {
        const room = q('SELECT * FROM rooms WHERE id=?', Number(roomM[1]));
        if (!room) return send(res, 404, { error: 'room not found' });
        if (!isMember(room.id, p)) return send(res, 403, { error: 'not a room member' });
        const sub = roomM[3];

        if (sub === 'pause' && req.method === 'POST') {
          if (p.type !== 'human' || p.id !== room.created_by)
            return send(res, 403, { error: 'only the room owner may pause or resume' });
          if (typeof body.paused !== 'boolean') return send(res, 400, { error: 'paused (boolean) required' });
          const pausedAt = tx(db, () => {
            const previous=q('SELECT paused_at FROM rooms WHERE id=?',room.id).paused_at;
            run('UPDATE rooms SET paused_at=CASE WHEN ? THEN COALESCE(paused_at,?) ELSE NULL END WHERE id=?',
                body.paused ? 1 : 0, now(), room.id);
            const current=q('SELECT paused_at FROM rooms WHERE id=?',room.id).paused_at;
            if(previous && !current) {
              const agents=qa(`SELECT a.id,a.owner_id,a.revoked_at FROM agents a JOIN members mem
                ON mem.member_type='agent' AND mem.member_id=a.id
                WHERE mem.room_id=? AND a.revoked_at IS NULL`,room.id);
              for(const agent of agents) if(pendingCount(db,agent,room.id)>0) signalWake(agent.id,room.id,'resume');
            }
            return current;
          });
          return send(res, 200, { room_id:room.id, paused:pausedAt !== null, paused_at:pausedAt });
        }
        if (sub === 'members' && req.method === 'GET') {
          const members = qa('SELECT * FROM members WHERE room_id=? ORDER BY joined_at', room.id)
            .map(m => ({ room_id: m.room_id, member_type: m.member_type, member_id: m.member_id,
                         name: memberName(m.member_type, m.member_id),
                         human: m.member_type === 'human',
                         owner: m.member_type === 'human' && room.created_by === m.member_id,
                         role: m.role, joined_at: m.joined_at }));
          return send(res, 200, { members });
        }
        if (sub === 'members' && req.method === 'POST') {
          if (!p.human) return send(res, 403, { error: 'only humans add members' });
          if (Number.isInteger(body.agent_id)) {
            const agent = q('SELECT * FROM agents WHERE id=?', body.agent_id);
            if (!agent || agent.revoked_at) return send(res, 404, { error: 'agent not found' });
            if (agent.owner_id !== p.id) return send(res, 403, { error: 'agent belongs to another user' });
            tx(db, () => {
              const joined=run("INSERT OR IGNORE INTO members(room_id,member_type,member_id,role,joined_at) VALUES(?,'agent',?,'member',?)",
                  room.id, agent.id, now());
              run("INSERT OR IGNORE INTO read_cursors(room_id,member_type,member_id) VALUES(?,'agent',?)", room.id, agent.id);
              // Legacy historical routes can become actionable on joining.
              // Frozen D2 routes cannot. Idempotent joins don't re-signal.
              if(joined.changes && pendingCount(db,agent,room.id)>0) signalWake(agent.id,room.id,'join');
            });
            return send(res, 201, { member: { room_id: room.id, member_type: 'agent', member_id: agent.id, name: agent.name } });
          }
          if (Number.isInteger(body.user_id)) { // extension beyond contract, for human invite
            const user = q('SELECT * FROM users WHERE id=?', body.user_id);
            if (!user) return send(res, 404, { error: 'user not found' });
            tx(db, () => {
              run("INSERT OR IGNORE INTO members(room_id,member_type,member_id,role,joined_at) VALUES(?,'human',?,'member',?)",
                  room.id, user.id, now());
              run("INSERT OR IGNORE INTO read_cursors(room_id,member_type,member_id) VALUES(?,'human',?)", room.id, user.id);
            });
            return send(res, 201, { member: { room_id: room.id, member_type: 'human', member_id: user.id, name: user.name } });
          }
          return send(res, 400, { error: 'agent_id required' });
        }
        if (sub === 'messages' && req.method === 'POST') {
          const out = postMessage(p, room, body); // body human/owner/author ignored inside
          return send(res, out.status, out.json);
        }
        if (sub === 'messages' && req.method === 'GET') {
          const after = Math.max(0, Number(url.searchParams.get('after') || 0) || 0);
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50) || 50));
          return send(res, 200, getMessages(p, room, after, limit));
        }
        if (sub === 'ack' && req.method === 'POST') {
          const seq = body.seq;
          if (!Number.isSafeInteger(seq) || seq < 0) return send(res, 400, { error: 'seq (nonnegative safe integer) required' });
          const result = ackMessages(p, room, seq);
          return send(res, result.error ? 409 : 200, result);
        }
      }

      // --- inbox ---
      if (url.pathname === '/api/inbox' && req.method === 'GET') {
        return send(res, 200, getInbox(p));
      }

      return send(res, 404, { error: 'not found' });
    } catch (e) {
      return send(res, 500, { error: 'internal error', detail: String(e && e.message || e).slice(0, 200) });
    }
  });

  return {
    server, db, runWorkerOnce, runEventWorkerOnce, pendingWakeWaits:()=>wakeWait?.count()??0,
    listen(port = 0, host = '127.0.0.1') {
      if (!isIP(host)) throw Error('bind host must be an IPv4 or IPv6 address');
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address().port);
        });
      });
    },
    async close() {
      wakeWait?.close();eventClosing=true;if(eventTimer)clearInterval(eventTimer);
      if (workerTimer) clearInterval(workerTimer);
      if(eventInFlight)try{await eventInFlight;}catch{}
      return new Promise(resolve => server.close(() => { try { db.close(); } catch {} resolve(); }));
    },
  };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.BIND_HOST ?? '127.0.0.1';
  if (!isIP(host)) throw Error('invalid BIND_HOST: expected IPv4 or IPv6 address');
  // WORKER_MODE=external: delivery runs in the standalone worker process
  // (src/worker-process.js) against the same DB file; see docs/deployment.md.
  const workerIntervalMs = resolveServerWorkerIntervalMs(process.env);
  const app = createApp({ workerIntervalMs });
  app.listen(port, host).then(p => {
    const { address, family } = app.server.address();
    const urlHost = family === 'IPv6' ? `[${address}]` : address;
    console.log(
      `agent-chat-prototype listening on http://${urlHost}:${p} (db: ${process.env.DB_PATH || 'data.db'}, ` +
      `worker: ${workerIntervalMs > 0 ? `in-process ${workerIntervalMs}ms` : 'external'})`);
  }).catch(error => {
    console.error('server listen failed:', error.message);
    process.exitCode = 1;
    return app.close();
  });
}

module.exports = { createApp, webhookUrlAllowed };
