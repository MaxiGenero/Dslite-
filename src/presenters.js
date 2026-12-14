// Forma pública de las entidades (nunca devolver password_hash/salt).
import { q } from "./db.js";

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
    created_at: row.created_at,
  };
}

export function presentServer(row, role = null) {
  return {
    id: row.id,
    name: row.name,
    owner_id: row.owner_id,
    is_public: Boolean(row.is_public),
    icon_url: row.icon_url ?? null,
    ...(role ? { role } : {}),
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
    created_at: row.created_at,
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
    created_at: row.created_at,
    edited_at: row.edited_at,
  };
}
