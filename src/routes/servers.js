import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  db,
  hasPerm,
  isBanned,
  isMember,
  memberRole,
  PERM_ALL,
  PERMS,
  permissionsOf,
  q,
  tx,
} from "../db.js";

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
import { presentRole, presentServer, presentUser } from "../presenters.js";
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

function requirePerm(request, serverId, perm, message = "Sin permiso para esta acción") {
  requireServerMember(request, serverId);
  if (!hasPerm(serverId, request.user.id, perm)) throw httpError(403, message);
}

function parsePermissions(value) {
  const n = Number(value ?? 0);
  if (!Number.isInteger(n) || n < 0 || n > PERM_ALL) {
    throw httpError(400, "permissions debe ser un entero entre 0 y el máximo de permisos");
  }
  return n;
}

function parseColor(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) {
    throw httpError(400, "color debe ser #RRGGBB o null");
  }
  return value.toLowerCase();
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
    return rows.map((r) => presentServer(r, r.role, permissionsOf(r.id, request.user.id)));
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
    requirePerm(request, id, PERMS.MANAGE_SERVER, "Sin permiso para editar el servidor");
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
    requirePerm(request, id, PERMS.MANAGE_SERVER, "Sin permiso para editar el servidor");
    const role = memberRole(id, request.user.id);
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
    requirePerm(request, id, PERMS.MANAGE_SERVER, "Sin permiso para editar el servidor");
    const role = memberRole(id, request.user.id);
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

  // Cambiar el rol de un miembro: legacy admin/member o un rol a medida
  // (role_id). Requiere MANAGE_ROLES; el del propietario no se toca.
  app.patch("/servers/:id/members/:userId/role", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    requirePerm(request, id, PERMS.MANAGE_ROLES, "Sin permiso para gestionar roles");
    const targetRole = memberRole(id, userId);
    if (!targetRole) throw httpError(404, "El usuario no es miembro");
    if (targetRole === "owner") throw httpError(403, "No se puede cambiar el rol del propietario");
    if (request.user.id === userId) throw httpError(403, "No podés cambiar tu propio rol");

    let newRole = "member";
    let roleId = null;
    if (request.body?.role_id !== undefined && request.body?.role_id !== null) {
      roleId = parseId(request.body.role_id, "role_id");
      const custom = db.prepare("SELECT id FROM roles WHERE id = ? AND server_id = ?").get(roleId, id);
      if (!custom) throw httpError(404, "Rol no encontrado en este servidor");
    } else {
      if (request.body?.role !== "admin" && request.body?.role !== "member") {
        throw httpError(400, "role debe ser 'admin' o 'member' (o mandá role_id)");
      }
      newRole = request.body.role;
    }
    db.prepare("UPDATE server_members SET role = ?, role_id = ? WHERE server_id = ? AND user_id = ?")
      .run(newRole, roleId, id, userId);
    const permissions = permissionsOf(id, userId);
    hub.broadcast(id, "SERVER_MEMBER_UPDATE", {
      server_id: id, user_id: userId, role: newRole, role_id: roleId, permissions,
    });
    return reply.send({ server_id: id, user_id: userId, role: newRole, role_id: roleId, permissions });
  });

  // Permiso de yell por servidor (owner/admin lo otorgan; owner/admin lo tienen siempre).
  app.patch("/servers/:id/members/:userId/yell", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    requirePerm(request, id, PERMS.MANAGE_ROLES, "Sin permiso para gestionar roles");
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
    requirePerm(request, id, PERMS.KICK_MEMBERS, "Sin permiso para mover usuarios de voz");
    const actorRole = memberRole(id, request.user.id);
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
    requirePerm(request, id, PERMS.KICK_MEMBERS, "Sin permiso para silenciar en voz");
    const actorRole = memberRole(id, request.user.id);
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
        `SELECT u.id, u.username, u.display_name, u.avatar_url, u.name_color, u.status, u.status_text, u.created_at,
                m.role, m.role_id, m.can_yell, m.joined_at
         FROM server_members m JOIN users u ON u.id = m.user_id
         WHERE m.server_id = ? ORDER BY m.joined_at`,
      )
      .all(id);
    const roleInfo = new Map(
      db.prepare("SELECT id, name, color FROM roles WHERE server_id = ?").all(id).map((r) => [r.id, r]),
    );
    return rows.map((r) => ({
      ...presentUser(r),
      role: r.role,
      role_id: r.role_id ?? null,
      role_name: r.role_id ? (roleInfo.get(r.role_id)?.name ?? null) : null,
      role_color: r.role_id ? (roleInfo.get(r.role_id)?.color ?? null) : null,
      permissions: permissionsOf(id, r.id),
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
    if (isBanned(id, request.user.id)) throw httpError(403, "Estás baneado de este servidor");
    if (isMember(id, request.user.id)) throw httpError(409, "Ya sos miembro de este servidor");

    db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'member')").run(id, request.user.id);
    hub.refreshSubscriptions(request.user.id);
    hub.broadcast(id, "SERVER_MEMBER_ADD", { server_id: id, user: presentUser(q.userById.get(request.user.id)) });
    return reply.code(201).send(presentServer(server, "member"));
  });

  app.post("/servers/:id/members", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    requirePerm(request, id, PERMS.MANAGE_ROLES, "Sin permiso para invitar miembros directamente");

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
    if (isBanned(id, target.id)) throw httpError(403, "Ese usuario está baneado de este servidor");
    if (isMember(id, target.id)) throw httpError(409, "El usuario ya es miembro");

    db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'member')").run(id, target.id);
    hub.refreshSubscriptions(target.id);
    hub.broadcast(id, "SERVER_MEMBER_ADD", { server_id: id, user: presentUser(target) });
    return reply.code(201).send({ server_id: id, user: presentUser(target), role: "member" });
  });

  app.delete("/servers/:id/members/:userId", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    requireServerMember(request, id);

    if (request.user.id !== userId && !hasPerm(id, request.user.id, PERMS.KICK_MEMBERS)) {
      throw httpError(403, "Sin permiso para expulsar usuarios");
    }
    const targetRole = memberRole(id, userId);
    if (!targetRole) throw httpError(404, "El usuario no es miembro");
    if (targetRole === "owner") throw httpError(400, "No se puede expulsar al owner");

    hub.removeUserFromVoice(id, userId);
    db.prepare("DELETE FROM server_members WHERE server_id = ? AND user_id = ?").run(id, userId);
    hub.broadcast(id, "SERVER_MEMBER_REMOVE", { server_id: id, user_id: userId });
    hub.refreshSubscriptions(userId);
    return reply.code(204).send();
  });

  // ── Roles a medida ─────────────────────────────────────────────────────────
  function roleOr404(serverId, roleId) {
    const r = db.prepare("SELECT * FROM roles WHERE id = ? AND server_id = ?").get(roleId, serverId);
    if (!r) throw httpError(404, "Rol no encontrado");
    return r;
  }

  app.get("/servers/:id/roles", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    requireServerMember(request, id);
    return db.prepare("SELECT * FROM roles WHERE server_id = ? ORDER BY id").all(id).map(presentRole);
  });

  app.post("/servers/:id/roles", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    requirePerm(request, id, PERMS.MANAGE_ROLES, "Sin permiso para gestionar roles");
    const name = requireString(request.body?.name, "name", { max: 60 });
    const color = parseColor(request.body?.color);
    const permissions = parsePermissions(request.body?.permissions);
    const info = db
      .prepare("INSERT INTO roles (server_id, name, color, permissions) VALUES (?, ?, ?, ?)")
      .run(id, name, color, permissions);
    const role = presentRole(db.prepare("SELECT * FROM roles WHERE id = ?").get(Number(info.lastInsertRowid)));
    hub.broadcast(id, "ROLE_CREATE", { server_id: id, role });
    return reply.code(201).send(role);
  });

  app.patch("/servers/:id/roles/:roleId", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    const roleId = parseId(request.params.roleId, "role id");
    requirePerm(request, id, PERMS.MANAGE_ROLES, "Sin permiso para gestionar roles");
    const before = roleOr404(id, roleId);
    const name = request.body?.name !== undefined ? requireString(request.body.name, "name", { max: 60 }) : before.name;
    const color = request.body?.color !== undefined ? parseColor(request.body.color) : before.color;
    const permissions =
      request.body?.permissions !== undefined ? parsePermissions(request.body.permissions) : before.permissions;
    db.prepare("UPDATE roles SET name = ?, color = ?, permissions = ? WHERE id = ?").run(name, color, permissions, roleId);
    const role = presentRole(db.prepare("SELECT * FROM roles WHERE id = ?").get(roleId));
    hub.broadcast(id, "ROLE_UPDATE", { server_id: id, role });
    return role;
  });

  app.delete("/servers/:id/roles/:roleId", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const roleId = parseId(request.params.roleId, "role id");
    requirePerm(request, id, PERMS.MANAGE_ROLES, "Sin permiso para gestionar roles");
    roleOr404(id, roleId);
    db.prepare("UPDATE server_members SET role_id = NULL WHERE server_id = ? AND role_id = ?").run(id, roleId);
    db.prepare("DELETE FROM roles WHERE id = ?").run(roleId);
    hub.broadcast(id, "ROLE_DELETE", { server_id: id, role_id: roleId });
    return reply.code(204).send();
  });

  // ── Invitaciones por link/código ───────────────────────────────────────────
  function presentInvite(row) {
    return {
      code: row.code,
      server_id: row.server_id,
      created_by: row.created_by,
      uses: row.uses,
      max_uses: row.max_uses ?? null,
      expires_at: row.expires_at ?? null,
      created_at: row.created_at,
    };
  }

  app.post("/servers/:id/invites", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    requireServerMember(request, id);
    let maxUses = null;
    if (request.body?.max_uses !== undefined && request.body?.max_uses !== null) {
      maxUses = parseId(request.body.max_uses, "max_uses");
    }
    let expiresAt = null;
    if (request.body?.expires_in_hours !== undefined && request.body?.expires_in_hours !== null) {
      const hours = Number(request.body.expires_in_hours);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
        throw httpError(400, "expires_in_hours debe ser un número de horas válido");
      }
      expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    }
    let code = randomBytes(6).toString("base64url");
    while (db.prepare("SELECT 1 FROM invites WHERE code = ?").get(code)) {
      code = randomBytes(6).toString("base64url");
    }
    db.prepare("INSERT INTO invites (code, server_id, created_by, max_uses, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(code, id, request.user.id, maxUses, expiresAt);
    const row = db.prepare("SELECT * FROM invites WHERE code = ?").get(code);
    return reply.code(201).send({ ...presentInvite(row), link: `/invite/${code}` });
  });

  app.get("/servers/:id/invites", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    requirePerm(request, id, PERMS.MANAGE_ROLES, "Sin permiso para gestionar invitaciones");
    const rows = db.prepare("SELECT * FROM invites WHERE server_id = ? ORDER BY created_at DESC").all(id);
    return rows.map(presentInvite);
  });

  app.delete("/servers/:id/invites/:code", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const code = String(request.params.code || "");
    const row = db.prepare("SELECT * FROM invites WHERE code = ?").get(code);
    if (!row || row.server_id !== id) throw httpError(404, "Invitación no encontrada");
    if (
      row.created_by !== request.user.id &&
      !hasPerm(id, request.user.id, PERMS.MANAGE_ROLES)
    ) {
      throw httpError(403, "Sin permiso para revocar esta invitación");
    }
    db.prepare("DELETE FROM invites WHERE code = ?").run(code);
    return reply.code(204).send();
  });

  app.get("/invites/:code", { preHandler: authenticate }, async (request) => {
    const code = String(request.params.code || "");
    const row = db.prepare("SELECT * FROM invites WHERE code = ?").get(code);
    if (!row) throw httpError(404, "Invitación no encontrada");
    const server = q.serverById.get(row.server_id);
    if (!server) throw httpError(404, "Servidor no encontrado");
    const count = db.prepare("SELECT COUNT(*) AS n FROM server_members WHERE server_id = ?").get(row.server_id);
    return { code, server: { ...presentServer(server), member_count: count.n }, uses: row.uses, max_uses: row.max_uses ?? null };
  });

  app.post("/invites/:code/join", { preHandler: authenticate }, async (request, reply) => {
    const code = String(request.params.code || "");
    const row = db.prepare("SELECT * FROM invites WHERE code = ?").get(code);
    if (!row) throw httpError(404, "Invitación no encontrada");
    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      throw httpError(410, "Esta invitación venció");
    }
    if (row.max_uses !== null && row.uses >= row.max_uses) {
      throw httpError(410, "Esta invitación ya no tiene usos");
    }
    if (isBanned(row.server_id, request.user.id)) {
      throw httpError(403, "Estás baneado de este servidor");
    }
    const server = q.serverById.get(row.server_id);
    if (!server) throw httpError(404, "Servidor no encontrado");
    if (isMember(row.server_id, request.user.id)) {
      return reply.send(presentServer(server, memberRole(row.server_id, request.user.id)));
    }
    db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'member')")
      .run(row.server_id, request.user.id);
    db.prepare("UPDATE invites SET uses = uses + 1 WHERE code = ?").run(code);
    hub.refreshSubscriptions(request.user.id);
    hub.broadcast(row.server_id, "SERVER_MEMBER_ADD", {
      server_id: row.server_id,
      user: presentUser(q.userById.get(request.user.id)),
    });
    return reply.code(201).send(presentServer(server, "member"));
  });

  // ── Bans ───────────────────────────────────────────────────────────────────
  app.get("/servers/:id/bans", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    requirePerm(request, id, PERMS.BAN_MEMBERS, "Sin permiso para ver baneos");
    const rows = db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.avatar_url, u.name_color, u.status, u.status_text, u.created_at, b.created_at AS banned_at
         FROM server_bans b JOIN users u ON u.id = b.user_id WHERE b.server_id = ? ORDER BY b.created_at DESC`,
      )
      .all(id);
    return rows.map((r) => ({ user: presentUser(r), banned_at: r.banned_at }));
  });

  app.post("/servers/:id/members/:userId/ban", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    requirePerm(request, id, PERMS.BAN_MEMBERS, "Sin permiso para banear usuarios");
    if (userId === request.user.id) throw httpError(400, "No podés banearte a vos mismo");
    const targetRole = memberRole(id, userId);
    if (targetRole === "owner") throw httpError(403, "No se puede banear al propietario");

    hub.removeUserFromVoice(id, userId);
    db.prepare("INSERT OR IGNORE INTO server_bans (server_id, user_id, banned_by) VALUES (?, ?, ?)").run(id, userId, request.user.id);
    if (targetRole) {
      db.prepare("DELETE FROM server_members WHERE server_id = ? AND user_id = ?").run(id, userId);
      hub.broadcast(id, "SERVER_MEMBER_REMOVE", { server_id: id, user_id: userId });
    }
    hub.refreshSubscriptions(userId);
    return reply.send({ ok: true });
  });

  app.delete("/servers/:id/members/:userId/ban", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    const userId = parseId(request.params.userId, "user id");
    requirePerm(request, id, PERMS.BAN_MEMBERS, "Sin permiso para quitar baneos");
    const info = db.prepare("DELETE FROM server_bans WHERE server_id = ? AND user_id = ?").run(id, userId);
    if (!info.changes) throw httpError(404, "Ese usuario no está baneado");
    return reply.code(204).send();
  });
}
