// Forma pública de las entidades (nunca devolver password_hash/salt).
import { channelMemberIds, db, q } from "./db.js";

/** Igual que presentUser pero incluye el email: SOLO para respuestas del propio usuario. */
export function presentSelfUser(row) {
  if (!row) return null;
  return { ...presentUser(row), email: row.email ?? null };
}

export function presentUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name || row.username,
    avatar_url: row.avatar_url ?? null,
    name_color: row.name_color ?? null,
    status: row.status ?? "online",
    status_text: row.status_text ?? "",
    created_at: row.created_at,
  };
}

export function presentServer(row, role = null, permissions = undefined) {
  return {
    id: row.id,
    name: row.name,
    owner_id: row.owner_id,
    is_public: Boolean(row.is_public),
    icon_url: row.icon_url ?? null,
    ...(role ? { role } : {}),
    ...(permissions !== undefined ? { permissions } : {}),
    ...(row.member_count !== undefined ? { member_count: row.member_count } : {}),
    created_at: row.created_at,
  };
}

export function presentChannel(row) {
  return {
    id: row.id,
    server_id: row.server_id,
    name: row.name,
    type: row.type,
    topic: row.topic,
    position: row.position,
    is_private: Boolean(row.is_private),
    slowmode_seconds: row.slowmode_seconds ?? 0,
    member_ids: row.is_private ? channelMemberIds(row.id) : [],
    created_at: row.created_at,
  };
}

// Usuarios mencionados (@username) que son miembros del servidor del canal.
function mentionsFor(channelId, content) {
  if (!content || !content.includes("@")) return [];
  const channel = q.channelById.get(channelId);
  if (!channel) return [];
  const wanted = new Set(
    [...content.matchAll(/@([A-Za-z0-9_.]+)/g)].map((m) => m[1].toLowerCase()),
  );
  if (!wanted.size) return [];
  const rows = db
    .prepare(
      `SELECT u.id, u.username FROM server_members m
       JOIN users u ON u.id = m.user_id WHERE m.server_id = ?`,
    )
    .all(channel.server_id);
  if (/(^|\s)@everyone\b/.test(content)) return rows.map((r) => r.id);
  return rows.filter((r) => wanted.has(r.username.toLowerCase())).map((r) => r.id);
}

function replyPreview(row) {
  if (!row.reply_to_id) return null;
  const orig = q.messageById.get(row.reply_to_id);
  if (!orig) return null;
  const author = q.userById.get(orig.author_id);
  return {
    id: orig.id,
    content: orig.content,
    author_id: orig.author_id,
    author_name: author ? author.display_name || author.username : "Usuario",
  };
}

export function presentMessage(row) {
  const author = row.author_id ? q.userById.get(row.author_id) : null;
  return {
    id: row.id,
    channel_id: row.channel_id,
    author_id: row.author_id,
    author: author ? presentUser(author) : null,
    content: row.content,
    reply_to_id: row.reply_to_id ?? null,
    reply: replyPreview(row),
    pinned_at: row.pinned_at ?? null,
    mentions: mentionsFor(row.channel_id, row.content),
    created_at: row.created_at,
    edited_at: row.edited_at,
  };
}

export function presentDm(row) {
  const author = q.userById.get(row.from_user_id);
  let reply = null;
  if (row.reply_to_id) {
    const orig = db.prepare("SELECT * FROM direct_messages WHERE id = ?").get(row.reply_to_id);
    if (orig) {
      reply = { id: orig.id, content: orig.content, author_id: orig.from_user_id };
    }
  }
  return {
    id: row.id,
    from_user_id: row.from_user_id,
    to_user_id: row.to_user_id,
    author: author ? presentUser(author) : null,
    content: row.content,
    reply_to_id: row.reply_to_id ?? null,
    reply,
    created_at: row.created_at,
    edited_at: row.edited_at,
  };
}

export function presentRole(row) {
  if (!row) return null;
  return {
    id: row.id,
    server_id: row.server_id,
    name: row.name,
    color: row.color ?? null,
    permissions: row.permissions,
    created_at: row.created_at,
  };
}
