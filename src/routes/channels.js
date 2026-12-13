import { db, memberRole, q } from "../db.js";
import { authenticate, httpError } from "../auth.js";
import { presentChannel } from "../presenters.js";
import { optionalString, parseId, requireString } from "../validate.js";

function requireMember(request, serverId) {
  const role = memberRole(serverId, request.user.id);
  if (!role) throw httpError(403, "No sos miembro de este servidor");
  return role;
}

function requireAdmin(request, serverId) {
  const role = requireMember(request, serverId);
  if (role !== "owner" && role !== "admin") throw httpError(403, "Requiere rol owner o admin");
  return role;
}

function getChannel(channelId) {
  const channel = q.channelById.get(channelId);
  if (!channel) throw httpError(404, "Canal no encontrado");
  return channel;
}

export function channelRoutes(app, hub) {
  app.get("/servers/:id/channels", { preHandler: authenticate }, async (request) => {
    const serverId = parseId(request.params.id, "server id");
    requireMember(request, serverId);
    const rows = db.prepare("SELECT * FROM channels WHERE server_id = ? ORDER BY position, id").all(serverId);
    return rows.map(presentChannel);
  });

  app.post("/servers/:id/channels", { preHandler: authenticate }, async (request, reply) => {
    const serverId = parseId(request.params.id, "server id");
    requireAdmin(request, serverId);

    const name = requireString(request.body?.name, "name", { max: 100 });
    const type = request.body?.type ?? "text";
    if (type !== "text" && type !== "voice") throw httpError(400, "type debe ser 'text' o 'voice'");
    const topic = optionalString(request.body?.topic, "topic", { max: 250 }) ?? "";

    const maxPos = db.prepare("SELECT COALESCE(MAX(position), -1) AS p FROM channels WHERE server_id = ?").get(serverId);
    const info = db
      .prepare("INSERT INTO channels (server_id, name, type, topic, position) VALUES (?, ?, ?, ?, ?)")
      .run(serverId, name, type, topic, maxPos.p + 1);
    const channel = q.channelById.get(Number(info.lastInsertRowid));

    hub.broadcast(serverId, "CHANNEL_CREATE", presentChannel(channel));
    return reply.code(201).send(presentChannel(channel));
  });

  app.get("/channels/:id", { preHandler: authenticate }, async (request) => {
    const channel = getChannel(parseId(request.params.id, "channel id"));
    requireMember(request, channel.server_id);
    return presentChannel(channel);
  });

  app.patch("/channels/:id", { preHandler: authenticate }, async (request) => {
    const channel = getChannel(parseId(request.params.id, "channel id"));
    requireAdmin(request, channel.server_id);

    const name = optionalString(request.body?.name, "name", { max: 100 });
    const topic = optionalString(request.body?.topic, "topic", { max: 250 });
    if (name === undefined && topic === undefined) throw httpError(400, "Nada para actualizar");

    const updated = {
      name: name ?? channel.name,
      topic: topic ?? channel.topic,
    };
    db.prepare("UPDATE channels SET name = ?, topic = ? WHERE id = ?").run(updated.name, updated.topic, channel.id);
    const fresh = q.channelById.get(channel.id);
    hub.broadcast(channel.server_id, "CHANNEL_UPDATE", presentChannel(fresh));
    return presentChannel(fresh);
  });

  app.delete("/channels/:id", { preHandler: authenticate }, async (request, reply) => {
    const channel = getChannel(parseId(request.params.id, "channel id"));
    requireAdmin(request, channel.server_id);
    db.prepare("DELETE FROM channels WHERE id = ?").run(channel.id);
    hub.broadcast(channel.server_id, "CHANNEL_DELETE", { id: channel.id, server_id: channel.server_id });
    return reply.code(204).send();
  });
}
