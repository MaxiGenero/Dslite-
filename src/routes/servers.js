import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db, isMember, memberRole, q, tx } from "../db.js";

function iconsDir() {
  return path.join(path.dirname(process.env.DATABASE_PATH || "data/app.db"), "icons");
}
function clearServerIconFiles(serverId) {
  try {
    for (const f of readdirSync(iconsDir())) {
      if (f.startsWith(`${serverId}.`)) rmSync(path.join(iconsDir(), f), { force: true });
    }
  } catch { /* todavía no hay carpeta */ }
}
import { authenticate, httpError } from "../auth.js";
import { presentServer, presentUser } from "../presenters.js";
import { optionalString, parseId, requireString } from "../validate.js";

function requireServerMember(request, serverId) {
  const role = memberRole(serverId, request.user.id);
  if (!role) throw httpError(403, "No sos miembro de este servidor");
  return role;
}

function requireServerAdmin(request, serverId) {
  const role = requireServerMember(request, serverId);
  if (role !== "owner" && role !== "admin") throw httpError(403, "Requiere rol owner o admin");
  return role;
}

export function serverRoutes(app, hub) {
  app.post("/servers", { preHandler: authenticate }, async (request, reply) => {
    const name = requireString(request.body?.name, "name", { max: 100 });
    if (request.body?.is_public !== undefined && typeof request.body.is_public !== "boolean") {
      throw httpError(400, "is_public debe ser boolean");
    }
    const isPublic = request.body?.is_public === true;

    const serverId = tx(() => {
      const info = db.prepare("INSERT INTO servers (name, owner_id, is_public) VALUES (?, ?, ?)").run(name, request.user.id, isPublic ? 1 : 0);
      const id = Number(info.lastInsertRowid);
      db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'owner')").run(id, request.user.id);
      db.prepare("INSERT INTO channels (server_id, name, type, topic, position) VALUES (?, 'general', 'text', '', 0)").run(id);
      return id;
    });

    hub.refreshSubscriptions(request.user.id);
    const server = q.serverById.get(serverId);
    return reply.code(201).send(presentServer(server, "owner"));
  });

  app.get("/servers", { preHandler: authenticate }, async (request) => {
    const rows = db
      .prepare(
        `SELECT s.*, m.role FROM servers s
         JOIN server_members m ON m.server_id = s.id
         WHERE m.user_id = ? ORDER BY s.id`,
      )
      .all(request.user.id);
    return rows.map((r) => presentServer(r, r.role));
  });

  // Descubrimiento: servidores públicos ajenos, con conteo de miembros.
  // OJO: esta ruta va antes que /servers/:id o "discover" se toma como id.
  app.get("/servers/discover", { preHandler: authenticate }, async (request) => {
    const search = typeof request.query.search === "string" ? request.query.search.trim().slice(0, 100) : "";
    const limit = Math.min(Math.max(parseInt(request.query.limit ?? "20", 10) || 20, 1), 50);
    const like = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = db.prepare(`
      SELECT s.*, (SELECT COUNT(*) FROM server_members m WHERE m.server_id = s.id) AS member_count
      FROM servers s
      WHERE s.is_public = 1
        AND s.name LIKE ? ESCAPE '\\'
        AND NOT EXISTS (SELECT 1 FROM server_members m2 WHERE m2.server_id = s.id AND m2.user_id = ?)
      ORDER BY member_count DESC, s.id DESC
      LIMIT ?`).all(like, request.user.id, limit);
    return rows.map((r) => presentServer(r));
  });

  app.get("/servers/:id", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    const role = requireServerMember(request, id);
    return presentServer(q.serverById.get(id), role);
  });

  app.patch("/servers/:id", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    requireServerAdmin(request, id);
    const name = optionalString(request.body?.name, "name", { max: 100 });
    let isPublic;
    if (request.body?.is_public !== undefined) {
      if (typeof request.body.is_public !== "boolean") throw httpError(400, "is_public debe ser boolean");
      isPublic = request.body.is_public;
    }
    if (name === undefined && isPublic === undefined) throw httpError(400, "Nada para actualizar");
    const before = q.serverById.get(id);
    db.prepare("UPDATE servers SET name = ?, is_public = ? WHERE id = ?")
      .run(name ?? before.name, (isPublic ?? Boolean(before.is_public)) ? 1 : 0, id);
    const server = q.serverById.get(id);
    hub.broadcast(id, "SERVER_UPDATE", { ...presentServer(server), server_id: id });
    return presentServer(server, memberRole(id, request.user.id));
  });

  // Ícono del servidor: llega recortado desde el front (data URL), se guarda
  // como archivo en el volumen (data/icons/<id>.<ext>). Solo owner/admin.
  app.patch("/servers/:id/icon", { preHandler: authenticate, bodyLimit: 700 * 1024 }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const role = requireServerAdmin(request, id);
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(request.body?.data_url || "");
    if (!match) throw httpError(400, "El ícono tiene que ser una imagen PNG, JPG o WebP.");
    const buffer = Buffer.from(match[2], "base64");
    if (buffer.length === 0 || buffer.length > 512 * 1024) {
      throw httpError(400, "La imagen es muy grande (máximo 512 KB ya procesada).");
    }
    mkdirSync(iconsDir(), { recursive: true });
    clearServerIconFiles(id);
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const filename = `${id}.${ext}`;
    writeFileSync(path.join(iconsDir(), filename), buffer);
    const iconUrl = `/icons/${filename}?v=${Date.now()}`;
    db.prepare("UPDATE servers SET icon_url = ? WHERE id = ?").run(iconUrl, id);
    return reply.send(presentServer(q.serverById.get(id), role));
  });

  app.delete("/servers/:id/icon", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const role = requireServerAdmin(request, id);
    clearServerIconFiles(id);
    db.prepare("UPDATE servers SET icon_url = NULL WHERE id = ?").run(id);
    return reply.send(presentServer(q.serverById.get(id), role));
  });

  app.delete("/servers/:id", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    if (memberRole(id, request.user.id) !== "owner") throw httpError(403, "Solo el owner puede borrar el servidor");
    const members = db.prepare("SELECT user_id FROM server_members WHERE server_id = ?").all(id);
    db.prepare("DELETE FROM servers WHERE id = ?").run(id);
    clearServerIconFiles(id);
    for (const m of members) hub.refreshSubscriptions(m.user_id);
    return reply.code(204).send();
  });

  // Cambiar el rol de un miembro (owner/admin; el del propietario no se toca).
  app.patch("/servers/:id/members/:userId/role", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    requireServerAdmin(request, id);
    const targetRole = memberRole(id, userId);
    if (!targetRole) throw httpError(404, "El usuario no es miembro");
    if (targetRole === "owner") throw httpError(403, "No se puede cambiar el rol del propietario");
    if (request.user.id === userId) throw httpError(403, "No podés cambiar tu propio rol");
    const newRole = request.body?.role;
    if (newRole !== "admin" && newRole !== "member") {
      throw httpError(400, "role debe ser 'admin' o 'member'");
    }
    db.prepare("UPDATE server_members SET role = ? WHERE server_id = ? AND user_id = ?").run(newRole, id, userId);
    hub.broadcast(id, "SERVER_MEMBER_UPDATE", { server_id: id, user_id: userId, role: newRole });
    return reply.send({ server_id: id, user_id: userId, role: newRole });
  });

  // Permiso de yell por servidor (owner/admin lo otorgan; owner/admin lo tienen siempre).
  app.patch("/servers/:id/members/:userId/yell", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    requireServerAdmin(request, id);
    const targetRole = memberRole(id, userId);
    if (!targetRole) throw httpError(404, "El usuario no es miembro");
    if (targetRole === "owner") throw httpError(403, "El propietario ya puede usar yell siempre");
    if (typeof request.body?.can_yell !== "boolean") throw httpError(400, "can_yell debe ser boolean");
    db.prepare("UPDATE server_members SET can_yell = ? WHERE server_id = ? AND user_id = ?")
      .run(request.body.can_yell ? 1 : 0, id, userId);
    const canYell = targetRole === "admin" || request.body.can_yell;
    hub.broadcast(id, "SERVER_MEMBER_UPDATE", { server_id: id, user_id: userId, role: targetRole, can_yell: canYell });
    return reply.send({ server_id: id, user_id: userId, can_yell: canYell });
  });

  // Mover a un usuario de canal de voz (owner/admin; al propietario solo el owner).
  app.post("/servers/:id/members/:userId/move-voice", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    const actorRole = requireServerAdmin(request, id);
    const targetRole = memberRole(id, userId);
    if (!targetRole) throw httpError(404, "El usuario no es miembro");
    if (targetRole === "owner" && actorRole !== "owner") {
      throw httpError(403, "Solo el propietario puede mover a otro propietario");
    }
    const channelId = parseId(request.body?.channel_id, "channel_id");
    const channel = q.channelById.get(channelId);
    if (!channel || channel.type !== "voice" || channel.server_id !== id) {
      throw httpError(400, "El destino tiene que ser un canal de voz de este servidor");
    }
    if (!hub.moveUserVoice(id, userId, channelId)) {
      throw httpError(409, "El usuario no está en un canal de voz");
    }
    return reply.send({ ok: true });
  });

  // Silenciar/reactivar el micrófono de un usuario en voz (owner/admin;
  // un admin no puede silenciar a otro admin ni al propietario).
  app.post("/servers/:id/members/:userId/voice-mute", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    const actorRole = requireServerAdmin(request, id);
    const targetRole = memberRole(id, userId);
    if (!targetRole) throw httpError(404, "El usuario no es miembro");
    if (targetRole === "owner") throw httpError(403, "No se puede silenciar al propietario");
    if (actorRole === "admin" && targetRole === "admin") {
      throw httpError(403, "Un administrador no puede silenciar a otro administrador");
    }
    if (typeof request.body?.muted !== "boolean") throw httpError(400, "muted debe ser boolean");
    const muted = request.body.muted;
    if (!hub.setUserForcedMute(id, userId, muted)) {
      throw httpError(409, "El usuario no está en un canal de voz");
    }
    return reply.send({ ok: true, muted });
  });

  app.get("/servers/:id/members", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    requireServerMember(request, id);
    const rows = db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.avatar_url, u.name_color, u.created_at, m.role, m.can_yell, m.joined_at
         FROM server_members m JOIN users u ON u.id = m.user_id
         WHERE m.server_id = ? ORDER BY m.joined_at`,
      )
      .all(id);
    return rows.map((r) => ({
      ...presentUser(r),
      role: r.role,
      can_yell: r.role === "owner" || r.role === "admin" || Boolean(r.can_yell),
      joined_at: r.joined_at,
    }));
  });

  // Unirse a un servidor público sin invitación.
  app.post("/servers/:id/join", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const server = q.serverById.get(id);
    if (!server) throw httpError(404, "Servidor no encontrado");
    if (!server.is_public) throw httpError(403, "Este servidor es privado");
    if (isMember(id, request.user.id)) throw httpError(409, "Ya sos miembro de este servidor");

    db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'member')").run(id, request.user.id);
    hub.refreshSubscriptions(request.user.id);
    hub.broadcast(id, "SERVER_MEMBER_ADD", { server_id: id, user: presentUser(q.userById.get(request.user.id)) });
    return reply.code(201).send(presentServer(server, "member"));
  });

  app.post("/servers/:id/members", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    requireServerAdmin(request, id);

    const username = optionalString(request.body?.username, "username");
    let target = username ? q.userByUsername.get(username) : null;
    // Tolerancia al escribir: username sin importar mayúsculas y, como último
    // recurso, nombre para mostrar si es único (ej. invitar a "Flor" cuando el
    // username es "Florbcorrea").
    if (!target && username) {
      target = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username) ?? null;
    }
    if (!target && username) {
      const byDisplay = db.prepare("SELECT * FROM users WHERE display_name = ?").all(username);
      if (byDisplay.length === 1) target = byDisplay[0];
    }
    if (!target && request.body?.user_id) target = q.userById.get(parseId(request.body.user_id, "user_id"));
    if (!target) throw httpError(404, "Usuario no encontrado: escribí el username exacto de la persona (no el nombre para mostrar)");
    if (isMember(id, target.id)) throw httpError(409, "El usuario ya es miembro");

    db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'member')").run(id, target.id);
    hub.refreshSubscriptions(target.id);
    hub.broadcast(id, "SERVER_MEMBER_ADD", { server_id: id, user: presentUser(target) });
    return reply.code(201).send({ server_id: id, user: presentUser(target), role: "member" });
  });

  app.delete("/servers/:id/members/:userId", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    const actorRole = requireServerMember(request, id);

    if (request.user.id !== userId && actorRole !== "owner" && actorRole !== "admin") {
      throw httpError(403, "Solo un admin/owner puede expulsar a otros");
    }
    const targetRole = memberRole(id, userId);
    if (!targetRole) throw httpError(404, "El usuario no es miembro");
    if (targetRole === "owner") throw httpError(400, "No se puede expulsar al owner");

    db.prepare("DELETE FROM server_members WHERE server_id = ? AND user_id = ?").run(id, userId);
    hub.broadcast(id, "SERVER_MEMBER_REMOVE", { server_id: id, user_id: userId });
    hub.refreshSubscriptions(userId);
    return reply.code(204).send();
  });
}
