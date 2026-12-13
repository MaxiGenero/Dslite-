import { db, isMember, memberRole, q, tx } from "../db.js";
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

    const serverId = tx(() => {
      const info = db.prepare("INSERT INTO servers (name, owner_id) VALUES (?, ?)").run(name, request.user.id);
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

  app.get("/servers/:id", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    const role = requireServerMember(request, id);
    return presentServer(q.serverById.get(id), role);
  });

  app.patch("/servers/:id", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    requireServerAdmin(request, id);
    const name = optionalString(request.body?.name, "name", { max: 100 });
    if (name === undefined) throw httpError(400, "Nada para actualizar");
    db.prepare("UPDATE servers SET name = ? WHERE id = ?").run(name, id);
    const server = q.serverById.get(id);
    hub.broadcast(id, "SERVER_UPDATE", { ...presentServer(server), server_id: id });
    return presentServer(server, memberRole(id, request.user.id));
  });

  app.delete("/servers/:id", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "server id");
    if (memberRole(id, request.user.id) !== "owner") throw httpError(403, "Solo el owner puede borrar el servidor");
    const members = db.prepare("SELECT user_id FROM server_members WHERE server_id = ?").all(id);
    db.prepare("DELETE FROM servers WHERE id = ?").run(id);
    for (const m of members) hub.refreshSubscriptions(m.user_id);
    return reply.code(204).send();
  });

  app.get("/servers/:id/members", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "server id");
    requireServerMember(request, id);
    const rows = db
      .prepare(
        `SELECT u.id, u.username, u.display_name, u.created_at, m.role, m.joined_at
         FROM server_members m JOIN users u ON u.id = m.user_id
         WHERE m.server_id = ? ORDER BY m.joined_at`,
      )
      .all(id);
    return rows.map((r) => ({ ...presentUser(r), role: r.role, joined_at: r.joined_at }));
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
