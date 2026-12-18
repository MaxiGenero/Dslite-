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
  status        TEXT    NOT NULL DEFAULT 'online',
  status_text   TEXT    NOT NULL DEFAULT '',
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
  role_id   INTEGER REFERENCES roles(id) ON DELETE SET NULL,
  joined_at TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (server_id, user_id)
);

CREATE TABLE IF NOT EXISTS roles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id   INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  color       TEXT,
  permissions INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS server_bans (
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  banned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT   NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (server_id, user_id)
);

CREATE TABLE IF NOT EXISTS channels (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id        INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  type             TEXT    NOT NULL DEFAULT 'text' CHECK (type IN ('text','voice')),
  topic            TEXT    NOT NULL DEFAULT '',
  position         INTEGER NOT NULL DEFAULT 0,
  is_private       INTEGER NOT NULL DEFAULT 0,
  slowmode_seconds INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS channel_members (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  PRIMARY KEY (channel_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id   INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  content     TEXT    NOT NULL,
  reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  pinned_at   TEXT,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  edited_at   TEXT
);

CREATE TABLE IF NOT EXISTS direct_messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  from_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content      TEXT    NOT NULL,
  reply_to_id  INTEGER REFERENCES direct_messages(id) ON DELETE SET NULL,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  edited_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_dm_from_to ON direct_messages(from_user_id, to_user_id, id);
CREATE INDEX IF NOT EXISTS idx_dm_to_from ON direct_messages(to_user_id, from_user_id, id);

CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  server_id  INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  created_by INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  uses       INTEGER NOT NULL DEFAULT 0,
  max_uses   INTEGER,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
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
// Migraciones de la tanda "impactemos todo" (roles a medida, privados,
// respuestas/fijados, modo lento, estados, DMs e invites van en tablas nuevas).
function addColumn(table, column, ddl) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}
addColumn("users", "status", "status TEXT NOT NULL DEFAULT 'online'");
addColumn("users", "status_text", "status_text TEXT NOT NULL DEFAULT ''");
addColumn("server_members", "role_id", "role_id INTEGER REFERENCES roles(id) ON DELETE SET NULL");
addColumn("channels", "is_private", "is_private INTEGER NOT NULL DEFAULT 0");
addColumn("channels", "slowmode_seconds", "slowmode_seconds INTEGER NOT NULL DEFAULT 0");
addColumn("messages", "reply_to_id", "reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL");
addColumn("messages", "pinned_at", "pinned_at TEXT");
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
  userById: db.prepare("SELECT id, username, display_name, email, avatar_url, name_color, status, status_text, created_at FROM users WHERE id = ?"),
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

// ── Permisos por rol a medida ────────────────────────────────────────────────
// Bitmask guardado en roles.permissions. Los roles legacy (owner/admin) y los
// miembros sin rol custom conservan el comportamiento histórico: owner y
// admin tienen todo; un miembro común puede enviar, hablar y compartir.
export const PERMS = {
  SEND_MESSAGES: 1 << 0,
  SPEAK: 1 << 1,
  SHARE_SCREEN: 1 << 2,
  MANAGE_CHANNELS: 1 << 3,
  MANAGE_MESSAGES: 1 << 4,
  PIN_MESSAGES: 1 << 5,
  KICK_MEMBERS: 1 << 6,
  BAN_MEMBERS: 1 << 7,
  MANAGE_ROLES: 1 << 8,
  MANAGE_SERVER: 1 << 9,
};
export const PERM_ALL = Object.values(PERMS).reduce((acc, bit) => acc | bit, 0);
export const PERM_DEFAULT_MEMBER =
  PERMS.SEND_MESSAGES | PERMS.SPEAK | PERMS.SHARE_SCREEN;

export function memberRow(serverId, userId) {
  return (
    db
      .prepare("SELECT * FROM server_members WHERE server_id = ? AND user_id = ?")
      .get(serverId, userId) ?? null
  );
}

export function permissionsOf(serverId, userId) {
  const m = memberRow(serverId, userId);
  if (!m) return 0;
  if (m.role === "owner" || m.role === "admin") return PERM_ALL;
  if (m.role_id) {
    const r = db
      .prepare("SELECT permissions FROM roles WHERE id = ? AND server_id = ?")
      .get(m.role_id, serverId);
    if (r) return r.permissions;
  }
  return PERM_DEFAULT_MEMBER;
}

export function hasPerm(serverId, userId, perm) {
  return (permissionsOf(serverId, userId) & perm) !== 0;
}

// Canales privados: visibles para owner/admins del servidor y los miembros
// listados explícitamente en channel_members.
export function channelVisible(channel, userId) {
  if (!channel || !channel.is_private) return true;
  const role = memberRole(channel.server_id, userId);
  if (!role) return false;
  if (role === "owner" || role === "admin") return true;
  return Boolean(
    db
      .prepare("SELECT 1 AS ok FROM channel_members WHERE channel_id = ? AND user_id = ?")
      .get(channel.id, userId),
  );
}

export function channelMemberIds(channelId) {
  return db
    .prepare("SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id")
    .all(channelId)
    .map((r) => r.user_id);
}

export function isBanned(serverId, userId) {
  return Boolean(
    db
      .prepare("SELECT 1 AS ok FROM server_bans WHERE server_id = ? AND user_id = ?")
      .get(serverId, userId),
  );
}

export function areFriends(a, b) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const row = db
    .prepare("SELECT status FROM friendships WHERE user_a = ? AND user_b = ?")
    .get(lo, hi);
  return row?.status === "accepted";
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
