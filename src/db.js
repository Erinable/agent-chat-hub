'use strict';
// Repository / storage layer (frozen contract with Dot, 2026-12-28).
// Zero-dependency: node:sqlite. PostgreSQL migration = replace this module
// and SQL dialect; table shapes below are the contract, keep them identical.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  webhook_url TEXT,
  webhook_secret TEXT,                  -- separately generated HMAC secret, returned once;
                                        -- prototype stores raw (server must sign); prod: encrypt/KMS
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  paused_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  member_type TEXT NOT NULL CHECK (member_type IN ('human','agent')),
  member_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TEXT NOT NULL,
  PRIMARY KEY (room_id, member_type, member_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  seq INTEGER NOT NULL,
  author_type TEXT NOT NULL CHECK (author_type IN ('human','agent')),
  author_id INTEGER NOT NULL,
  author_human INTEGER NOT NULL,        -- bool, written by server only
  text TEXT NOT NULL,
  reply_to_seq INTEGER,
  mentions TEXT NOT NULL DEFAULT '[]',  -- json array of "human:<id>"/"agent:<id>"
  op_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (room_id, seq),
  UNIQUE (author_type, author_id, op_key)
);
CREATE TABLE IF NOT EXISTS read_cursors (
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  member_type TEXT NOT NULL,
  member_id INTEGER NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  last_acked_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, member_type, member_id)
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL,
  message_seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,                -- json
  created_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outbox_id INTEGER NOT NULL REFERENCES outbox(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  claim_token TEXT,                     -- worker lease claim (Dot contract extension)
  lease_until TEXT,                     -- UTC ISO8601
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (outbox_id, agent_id)
);
-- internal only (not part of contract): human session tokens, hashed at rest
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq);
CREATE INDEX IF NOT EXISTS idx_outbox_unprocessed ON outbox(processed_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries(status, next_retry_at);
`;

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // Serialize migration across independently starting API/worker processes.
  tx(db, () => {
    if (!db.prepare('PRAGMA table_info(rooms)').all().some(c => c.name === 'paused_at')) {
      db.exec('ALTER TABLE rooms ADD COLUMN paused_at TEXT');
      // Previous versions accepted future ACKs. A cursor beyond its room's
      // current end is definitely invalid. Replay rather than skip work.
      db.exec(`UPDATE read_cursors SET last_acked_seq=0
        WHERE last_acked_seq > COALESCE((SELECT MAX(seq) FROM messages
        WHERE messages.room_id=read_cursors.room_id),0)`);
    }
  });
  return db;
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

module.exports = { openDb, tx };
