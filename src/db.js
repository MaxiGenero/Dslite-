// SQLite integrado de Node (node:sqlite): cero dependencias nativas,
// un solo archivo en disco. Suficiente (y más rápido) para esta escala.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const path = process.env.DATABASE_PATH || "data/app.db";
mkdirSync(dirname(path), { recursive: true });

export const db = new DatabaseSync(path);
// WAL por defecto; DELETE para entornos con watcher de archivos (Glitch reinicia al ver cambios).
const journalMode = process.env.DATABASE_JOURNAL === "delete" ? "DELETE" : "WAL";
db.exec(`PRAGMA journal_mode = ${journalMode}; PRAGMA foreign_keys = ON;`);

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE,
  display_name  TEXT    NOT NULL DEFAULT '',
  email         TEXT,
  name_color    TEXT,
  avatar_url    TEXT,
  password_hash TEXT    NOT NULL,
  salt          TEXT    NOT NULL,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS password_resets (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_password_resets_token ON password_resets(token_hash);

CREATE TABLE IF NOT EXISTS friendships (
  user_a       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX IF NOT EXISTS idx_friendships_user_b ON friendships(user_b);

CREATE TABLE IF NOT EXISTS servers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_public  INTEGER NOT NULL DEFAULT 0,
  icon_url   TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS server_members (
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  role      TEXT    NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  joined_at TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (server_id, user_id)
);

CREATE TABLE IF NOT EXISTS channels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id  INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  type       TEXT    NOT NULL DEFAULT 'text' CHECK (type IN ('text','voice')),
  topic      TEXT    NOT NULL DEFAULT '',
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id  INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  content    TEXT    NOT NULL,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  edited_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_id ON messages(channel_id, id);
CREATE INDEX IF NOT EXISTS idx_channels_server     ON channels(server_id);
CREATE INDEX IF NOT EXISTS idx_members_user        ON server_members(user_id);
`);

// Migración para bases ya creadas: servidores públicos descubribles (default privado).
if (!db.prepare("PRAGMA table_info(servers)").all().some((c) => c.name === "is_public")) {
  db.exec("ALTER TABLE servers ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0");
}
if (!db.prepare("PRAGMA table_info(servers)").all().some((c) => c.name === "icon_url")) {
  db.exec("ALTER TABLE servers ADD COLUMN icon_url TEXT");
}
if (!db.prepare("PRAGMA table_info(server_members)").all().some((c) => c.name === "can_yell")) {
  db.exec("ALTER TABLE server_members ADD COLUMN can_yell INTEGER NOT NULL DEFAULT 0");
}
// Migraciones para bases ya creadas.
if (!db.prepare("PRAGMA table_info(users)").all().some((c) => c.name === "email")) {
  db.exec("ALTER TABLE users ADD COLUMN email TEXT");
}
if (!db.prepare("PRAGMA table_info(users)").all().some((c) => c.name === "avatar_url")) {
  db.exec("ALTER TABLE users ADD COLUMN avatar_url TEXT");
}
if (!db.prepare("PRAGMA table_info(users)").all().some((c) => c.name === "name_color")) {
  db.exec("ALTER TABLE users ADD COLUMN name_color TEXT");
}
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL");
} catch (err) {
  console.error("[db] No se pudo crear el índice único de email:", err.message);
}
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE)");
} catch (err) {
  console.error("[db] No se pudo crear el índice único de username (sin mayúsculas):", err.message);
}

export const q = {
  userById: db.prepare("SELECT id, username, display_name, email, avatar_url, name_color, created_at FROM users WHERE id = ?"),
  userByUsername: db.prepare("SELECT * FROM users WHERE username = ?"),
  serverById: db.prepare("SELECT * FROM servers WHERE id = ?"),
  member: db.prepare("SELECT role FROM server_members WHERE server_id = ? AND user_id = ?"),
  channelById: db.prepare("SELECT * FROM channels WHERE id = ?"),
  messageById: db.prepare("SELECT * FROM messages WHERE id = ?"),
};

export function isMember(serverId, userId) {
  return Boolean(q.member.get(serverId, userId));
}

export function memberRole(serverId, userId) {
  return q.member.get(serverId, userId)?.role ?? null;
}

export function serverIdsOf(userId) {
  return db
    .prepare("SELECT server_id FROM server_members WHERE user_id = ?")
    .all(userId)
    .map((r) => r.server_id);
}

// Transacción manual: node:sqlite es sincrónico, así que basta un
// BEGIN/COMMIT/ROLLBACK alrededor de las operaciones compuestas.
export function tx(fn) {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
