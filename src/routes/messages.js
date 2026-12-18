import { channelVisible, db, hasPerm, memberRole, PERMS, q } from "../db.js";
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

function requireVisibleChannel(request, channel) {
  requireMember(request, channel.server_id);
  if (!channelVisible(channel, request.user.id)) {
    throw httpError(403, "Este canal es privado");
  }
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, "\\$&");
}

export function messageRoutes(app, hub) {
  app.get("/channels/:id/messages", { preHandler: authenticate }, async (request) => {
    const channelId = parseId(request.params.id, "channel id");
    const channel = getChannel(channelId);
    requireVisibleChannel(request, channel);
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
    requireVisibleChannel(request, channel);
    if (channel.type !== "text") throw httpError(400, "Los canales de voz no tienen mensajes");
    if (!hasPerm(channel.server_id, request.user.id, PERMS.SEND_MESSAGES)) {
      throw httpError(403, "No tenés permiso para enviar mensajes en este servidor");
    }

    // Modo lento: un mensaje cada N segundos (owner/admins y quienes
    // gestionan canales quedan exentos).
    if (channel.slowmode_seconds > 0) {
      const role = memberRole(channel.server_id, request.user.id);
      const exempt =
        role === "owner" ||
        role === "admin" ||
        hasPerm(channel.server_id, request.user.id, PERMS.MANAGE_CHANNELS);
      if (!exempt) {
        const last = db
          .prepare("SELECT created_at FROM messages WHERE channel_id = ? AND author_id = ? ORDER BY id DESC LIMIT 1")
          .get(channelId, request.user.id);
        if (last) {
          const waitMs = channel.slowmode_seconds * 1000 - (Date.now() - Date.parse(last.created_at.replace(" ", "T") + "Z"));
          if (waitMs > 0) {
            throw httpError(429, `Modo lento: esperá ${Math.ceil(waitMs / 1000)}s entre mensajes`);
          }
        }
      }
    }

    const content = requireString(request.body?.content, "content", { max: 2000 });

    let replyToId = null;
    if (request.body?.reply_to_id !== undefined && request.body?.reply_to_id !== null) {
      replyToId = parseId(request.body.reply_to_id, "reply_to_id");
      const orig = q.messageById.get(replyToId);
      if (!orig || orig.channel_id !== channelId) {
        throw httpError(400, "El mensaje al que respondés no está en este canal");
      }
    }

    const info = db
      .prepare("INSERT INTO messages (channel_id, author_id, content, reply_to_id) VALUES (?, ?, ?, ?)")
      .run(channelId, request.user.id, content, replyToId);
    const message = presentMessage(q.messageById.get(Number(info.lastInsertRowid)));

    hub.broadcastChannelEvent(channel, "MESSAGE_CREATE", message);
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

    hub.broadcastChannelEvent(channel, "MESSAGE_UPDATE", message);
    return message;
  });

  app.delete("/messages/:id", { preHandler: authenticate }, async (request, reply) => {
    const messageId = parseId(request.params.id, "message id");
    const row = q.messageById.get(messageId);
    if (!row) throw httpError(404, "Mensaje no encontrado");

    const channel = q.channelById.get(row.channel_id);
    requireVisibleChannel(request, channel);
    const isAuthor = row.author_id === request.user.id;
    const canModerate = hasPerm(channel.server_id, request.user.id, PERMS.MANAGE_MESSAGES);
    if (!isAuthor && !canModerate) throw httpError(403, "Sin permiso para borrar este mensaje");

    db.prepare("DELETE FROM messages WHERE id = ?").run(messageId);
    hub.broadcastChannelEvent(channel, "MESSAGE_DELETE", { id: messageId, channel_id: row.channel_id });
    return reply.code(204).send();
  });

  // Fijar/desfijar (permiso PIN_MESSAGES; owner/admin lo tienen por su rol).
  app.post("/messages/:id/pin", { preHandler: authenticate }, async (request) => {
    const messageId = parseId(request.params.id, "message id");
    const row = q.messageById.get(messageId);
    if (!row) throw httpError(404, "Mensaje no encontrado");
    const channel = q.channelById.get(row.channel_id);
    requireVisibleChannel(request, channel);
    if (!hasPerm(channel.server_id, request.user.id, PERMS.PIN_MESSAGES)) {
      throw httpError(403, "Sin permiso para fijar mensajes");
    }
    if (typeof request.body?.pinned !== "boolean") {
      throw httpError(400, "pinned debe ser boolean");
    }
    db.prepare("UPDATE messages SET pinned_at = ? WHERE id = ?").run(
      request.body.pinned ? new Date().toISOString() : null,
      messageId,
    );
    const message = presentMessage(q.messageById.get(messageId));
    hub.broadcastChannelEvent(channel, "MESSAGE_UPDATE", message);
    return message;
  });

  app.get("/channels/:id/pinned", { preHandler: authenticate }, async (request) => {
    const channelId = parseId(request.params.id, "channel id");
    const channel = getChannel(channelId);
    requireVisibleChannel(request, channel);
    const rows = db
      .prepare("SELECT * FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL ORDER BY pinned_at DESC LIMIT 50")
      .all(channelId);
    return rows.map(presentMessage);
  });

  // Buscar en todo el servidor (solo canales visibles para quien busca).
  app.get("/servers/:id/search", { preHandler: authenticate }, async (request) => {
    const serverId = parseId(request.params.id, "server id");
    requireMember(request, serverId);
    const qtext = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 100) : "";
    if (!qtext) return [];
    const rows = db
      .prepare(
        `SELECT m.* FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE c.server_id = ? AND c.type = 'text' AND m.content LIKE ? ESCAPE '\\'
         ORDER BY m.id DESC LIMIT 50`,
      )
      .all(serverId, `%${escapeLike(qtext)}%`);
    return rows.filter((r) => channelVisible(q.channelById.get(r.channel_id), request.user.id)).map(presentMessage);
  });
}
