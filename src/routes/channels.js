import { channelVisible, db, hasPerm, isMember, memberRole, PERMS, q } from "../db.js";
import { authenticate, httpError } from "../auth.js";
import { presentChannel } from "../presenters.js";
import { optionalString, parseId, requireString } from "../validate.js";

function requireMember(request, serverId) {
  const role = memberRole(serverId, request.user.id);
  if (!role) throw httpError(403, "No sos miembro de este servidor");
  return role;
}

function requireManageChannels(request, serverId) {
  requireMember(request, serverId);
  if (!hasPerm(serverId, request.user.id, PERMS.MANAGE_CHANNELS)) {
    throw httpError(403, "Sin permiso para gestionar canales");
  }
}

function getChannel(channelId) {
  const channel = q.channelById.get(channelId);
  if (!channel) throw httpError(404, "Canal no encontrado");
  return channel;
}

function parseSlowmode(value) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 3600) {
    throw httpError(400, "slowmode_seconds debe ser un entero entre 0 y 3600");
  }
  return n;
}

function parseMemberIds(value, serverId) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw httpError(400, "member_ids debe ser una lista de ids");
  const ids = [...new Set(value.map((v) => parseId(v, "member_id")))];
  for (const uid of ids) {
    if (!isMember(serverId, uid)) throw httpError(400, `El usuario ${uid} no es miembro del servidor`);
  }
  return ids;
}

function setChannelMembers(channelId, ids) {
  db.prepare("DELETE FROM channel_members WHERE channel_id = ?").run(channelId);
  const stmt = db.prepare("INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)");
  for (const uid of ids) stmt.run(channelId, uid);
}

export function channelRoutes(app, hub) {
  app.get("/servers/:id/channels", { preHandler: authenticate }, async (request) => {
    const serverId = parseId(request.params.id, "server id");
    requireMember(request, serverId);
    const rows = db.prepare("SELECT * FROM channels WHERE server_id = ? ORDER BY position, id").all(serverId);
    return rows.filter((r) => channelVisible(r, request.user.id)).map(presentChannel);
  });

  app.post("/servers/:id/channels", { preHandler: authenticate }, async (request, reply) => {
    const serverId = parseId(request.params.id, "server id");
    requireManageChannels(request, serverId);

    const name = requireString(request.body?.name, "name", { max: 100 });
    const type = request.body?.type ?? "text";
    if (type !== "text" && type !== "voice") throw httpError(400, "type debe ser 'text' o 'voice'");
    const topic = optionalString(request.body?.topic, "topic", { max: 250 }) ?? "";
    const isPrivate = request.body?.is_private === true;
    const slowmode = parseSlowmode(request.body?.slowmode_seconds) ?? 0;
    const memberIds = parseMemberIds(request.body?.member_ids, serverId) ?? [];

    const maxPos = db.prepare("SELECT COALESCE(MAX(position), -1) AS p FROM channels WHERE server_id = ?").get(serverId);
    const channelId = Number(
      db
        .prepare("INSERT INTO channels (server_id, name, type, topic, position, is_private, slowmode_seconds) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(serverId, name, type, topic, maxPos.p + 1, isPrivate ? 1 : 0, slowmode).lastInsertRowid,
    );
    if (isPrivate && memberIds.length) setChannelMembers(channelId, memberIds);
    const channel = q.channelById.get(channelId);

    hub.broadcastChannelEvent(channel, "CHANNEL_CREATE", presentChannel(channel));
    return reply.code(201).send(presentChannel(channel));
  });

  app.get("/channels/:id", { preHandler: authenticate }, async (request) => {
    const channel = getChannel(parseId(request.params.id, "channel id"));
    requireMember(request, channel.server_id);
    if (!channelVisible(channel, request.user.id)) throw httpError(403, "Este canal es privado");
    return presentChannel(channel);
  });

  app.patch("/channels/:id", { preHandler: authenticate }, async (request) => {
    const channel = getChannel(parseId(request.params.id, "channel id"));
    requireManageChannels(request, channel.server_id);

    const name = optionalString(request.body?.name, "name", { max: 100 });
    const topic = optionalString(request.body?.topic, "topic", { max: 250 });
    const slowmode = parseSlowmode(request.body?.slowmode_seconds);
    let isPrivate;
    if (request.body?.is_private !== undefined) {
      if (typeof request.body.is_private !== "boolean") throw httpError(400, "is_private debe ser boolean");
      isPrivate = request.body.is_private;
    }
    const memberIds = parseMemberIds(request.body?.member_ids, channel.server_id);

    if (
      name === undefined &&
      topic === undefined &&
      slowmode === undefined &&
      isPrivate === undefined &&
      memberIds === undefined
    ) {
      throw httpError(400, "Nada para actualizar");
    }

    const nextPrivate = isPrivate ?? Boolean(channel.is_private);
    db.prepare("UPDATE channels SET name = ?, topic = ?, slowmode_seconds = ?, is_private = ? WHERE id = ?").run(
      name ?? channel.name,
      topic ?? channel.topic,
      slowmode ?? channel.slowmode_seconds ?? 0,
      nextPrivate ? 1 : 0,
      channel.id,
    );
    if (memberIds !== undefined) setChannelMembers(channel.id, nextPrivate ? memberIds : []);
    if (!nextPrivate && isPrivate === false) {
      db.prepare("DELETE FROM channel_members WHERE channel_id = ?").run(channel.id);
    }
    const fresh = q.channelById.get(channel.id);
    hub.broadcastChannelEvent(fresh, "CHANNEL_UPDATE", presentChannel(fresh));
    return presentChannel(fresh);
  });

  app.delete("/channels/:id", { preHandler: authenticate }, async (request, reply) => {
    const channel = getChannel(parseId(request.params.id, "channel id"));
    requireManageChannels(request, channel.server_id);
    db.prepare("DELETE FROM channels WHERE id = ?").run(channel.id);
    hub.broadcastChannelEvent(channel, "CHANNEL_DELETE", { id: channel.id, server_id: channel.server_id });
    return reply.code(204).send();
  });
}
