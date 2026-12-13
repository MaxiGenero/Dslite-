import { db, memberRole, q } from "../db.js";
import { authenticate, httpError } from "../auth.js";
import { presentMessage } from "../presenters.js";
import { parseId, requireString } from "../validate.js";

function getChannel(channelId) {
  const channel = q.channelById.get(channelId);
  if (!channel) throw httpError(404, "Canal no encontrado");
  return channel;
}

function requireMember(request, serverId) {
  const role = memberRole(serverId, request.user.id);
  if (!role) throw httpError(403, "No sos miembro de este servidor");
  return role;
}

export function messageRoutes(app, hub) {
  app.get("/channels/:id/messages", { preHandler: authenticate }, async (request) => {
    const channelId = parseId(request.params.id, "channel id");
    const channel = getChannel(channelId);
    requireMember(request, channel.server_id);
    if (channel.type !== "text") throw httpError(400, "Los canales de voz no tienen mensajes");

    const limit = Math.min(Math.max(parseInt(request.query.limit ?? "50", 10) || 50, 1), 100);
    const before = request.query.before ? parseId(request.query.before, "before") : null;

    const rows = before
      ? db.prepare("SELECT * FROM messages WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?").all(channelId, before, limit)
      : db.prepare("SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?").all(channelId, limit);

    // Orden cronológico ascendente dentro de la página (el cursor va en `before`).
    return rows.reverse().map(presentMessage);
  });

  app.post("/channels/:id/messages", { preHandler: authenticate }, async (request, reply) => {
    const channelId = parseId(request.params.id, "channel id");
    const channel = getChannel(channelId);
    requireMember(request, channel.server_id);
    if (channel.type !== "text") throw httpError(400, "Los canales de voz no tienen mensajes");

    const content = requireString(request.body?.content, "content", { max: 2000 });
    const info = db.prepare("INSERT INTO messages (channel_id, author_id, content) VALUES (?, ?, ?)").run(channelId, request.user.id, content);
    const message = presentMessage(q.messageById.get(Number(info.lastInsertRowid)));

    hub.broadcast(channel.server_id, "MESSAGE_CREATE", message);
    return reply.code(201).send(message);
  });

  app.patch("/messages/:id", { preHandler: authenticate }, async (request) => {
    const messageId = parseId(request.params.id, "message id");
    const row = q.messageById.get(messageId);
    if (!row) throw httpError(404, "Mensaje no encontrado");
    if (row.author_id !== request.user.id) throw httpError(403, "Solo el autor puede editar");

    const content = requireString(request.body?.content, "content", { max: 2000 });
    db.prepare("UPDATE messages SET content = ?, edited_at = datetime('now') WHERE id = ?").run(content, messageId);
    const channel = q.channelById.get(row.channel_id);
    const message = presentMessage(q.messageById.get(messageId));

    hub.broadcast(channel.server_id, "MESSAGE_UPDATE", message);
    return message;
  });

  app.delete("/messages/:id", { preHandler: authenticate }, async (request, reply) => {
    const messageId = parseId(request.params.id, "message id");
    const row = q.messageById.get(messageId);
    if (!row) throw httpError(404, "Mensaje no encontrado");

    const channel = q.channelById.get(row.channel_id);
    const role = requireMember(request, channel.server_id);
    const isAuthor = row.author_id === request.user.id;
    const isModerator = role === "owner" || role === "admin";
    if (!isAuthor && !isModerator) throw httpError(403, "Sin permiso para borrar este mensaje");

    db.prepare("DELETE FROM messages WHERE id = ?").run(messageId);
    hub.broadcast(channel.server_id, "MESSAGE_DELETE", { id: messageId, channel_id: row.channel_id });
    return reply.code(204).send();
  });
}
