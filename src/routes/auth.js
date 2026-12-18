import { readdirSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { areFriends, db, q } from "../db.js";
import { authenticate, checkPassword, hashPassword, httpError, signToken } from "../auth.js";
import { sendPasswordResetEmail } from "../mail.js";
import { presentDm, presentSelfUser, presentUser } from "../presenters.js";
import { optionalString, parseId, requireString } from "../validate.js";

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function avatarsDir() {
  return path.join(path.dirname(process.env.DATABASE_PATH || "data/app.db"), "avatars");
}

function publicBaseUrl(request) {
  if (process.env.APP_PUBLIC_URL) return process.env.APP_PUBLIC_URL.replace(/\/*$/, "");
  const proto = request.headers["x-forwarded-proto"] || request.protocol || "http";
  const host = request.headers["x-forwarded-host"] || request.headers.host || "localhost:3000";
  return `${proto}://${host}`;
}

function friendPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

export function authRoutes(app, hub) {
  app.post("/auth/register", async (request, reply) => {
    const username = requireString(request.body?.username, "username");
    const email = requireString(request.body?.email, "email").trim().toLowerCase();
    const password = request.body?.password;
    const displayName = optionalString(request.body?.display_name, "display_name", { max: 64 });

    if (!USERNAME_RE.test(username)) {
      throw httpError(400, "username: 3-32 caracteres (letras, números, _ . -)");
    }
    if (!EMAIL_RE.test(email)) {
      throw httpError(400, "email inválido");
    }
    if (typeof password !== "string" || password.length < 8) {
      throw httpError(400, "password debe tener al menos 8 caracteres");
    }
    // Unicidad sin importar mayúsculas: "Maxi" y "maxi" son el mismo usuario.
    if (db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username)) {
      throw httpError(409, "El username ya está en uso");
    }
    if (db.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE").get(email)) {
      throw httpError(409, "El email ya está registrado");
    }

    const { salt, hash } = hashPassword(password);
    const info = db
      .prepare("INSERT INTO users (username, display_name, email, password_hash, salt) VALUES (?, ?, ?, ?, ?)")
      .run(username, displayName || username, email, hash, salt);
    const user = q.userById.get(Number(info.lastInsertRowid));

    return reply.code(201).send({ user: presentSelfUser(user), token: signToken(user) });
  });

  app.post("/auth/login", async (request, reply) => {
    const username = requireString(request.body?.username, "username");
    const password = request.body?.password;
    if (typeof password !== "string" || !password) throw httpError(400, "password es requerida");

    const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
    // Mismo mensaje exista o no el usuario (no filtrar qué usernames existen).
    if (!user || !checkPassword(password, user.salt, user.password_hash)) {
      throw httpError(401, "Credenciales inválidas");
    }
    return reply.send({ user: presentSelfUser(user), token: signToken(user) });
  });

  // Pedir el link de restablecimiento: siempre responde lo mismo, exista o no la cuenta.
  app.post("/auth/forgot-password", async (request, reply) => {
    const email = requireString(request.body?.email, "email").trim().toLowerCase();
    const user = db.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").get(email);
    if (user?.email) {
      // Un solo link activo por usuario: los anteriores quedan invalidados.
      db.prepare("DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL").run(user.id);
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      db.prepare("INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)")
        .run(user.id, hashToken(token), expiresAt);
      const link = `${publicBaseUrl(request)}/?token=${encodeURIComponent(token)}`;
      try {
        await sendPasswordResetEmail({ to: user.email, username: user.display_name || user.username, link });
      } catch (err) {
        console.error("[auth] No se pudo enviar el mail de restablecimiento:", err.message);
      }
    }
    return reply.send({ ok: true });
  });

  // Canjear el link del mail por una contraseña nueva (un solo uso, 1 hora).
  app.post("/auth/reset-password", async (request, reply) => {
    const token = requireString(request.body?.token, "token");
    const newPassword = request.body?.new_password;
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      throw httpError(400, "new_password debe tener al menos 8 caracteres");
    }
    const row = db.prepare(
      "SELECT pr.* FROM password_resets pr WHERE pr.token_hash = ?",
    ).get(hashToken(token.trim()));
    if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) {
      throw httpError(401, "El link no es válido o ya venció. Pedí uno nuevo.");
    }
    const { salt, hash } = hashPassword(newPassword);
    db.prepare("UPDATE users SET password_hash = ?, salt = ? WHERE id = ?").run(hash, salt, row.user_id);
    const now = new Date().toISOString();
    db.prepare("UPDATE password_resets SET used_at = ? WHERE id = ?").run(now, row.id);
    db.prepare("DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL").run(row.user_id);
    return reply.send({ ok: true });
  });

  // ── Amistades ──────────────────────────────────────────────────────────────
  app.get("/users/me/friends", { preHandler: authenticate }, async (request) => {
    const rows = db.prepare(`
      SELECT f.status, f.requested_by, f.created_at,
             u.id AS friend_id, u.username, u.display_name, u.avatar_url, u.name_color,
             u.status AS friend_status, u.status_text AS friend_status_text, u.created_at AS friend_created_at
      FROM friendships f
      JOIN users u ON u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
      WHERE f.user_a = ? OR f.user_b = ?
      ORDER BY f.created_at DESC`).all(request.user.id, request.user.id, request.user.id);
    return rows.map((r) => ({
      user: presentUser({
        id: r.friend_id, username: r.username, display_name: r.display_name,
        avatar_url: r.avatar_url, name_color: r.name_color, status: r.friend_status,
        status_text: r.friend_status_text, created_at: r.friend_created_at,
      }),
      status: r.status,
      requested_by: r.requested_by,
      online: hub?.isOnline ? hub.isOnline(r.friend_id) && r.friend_status !== "invisible" : false,
      voice: hub?.voiceLocationOf ? hub.voiceLocationOf(r.friend_id) : null,
    }));
  });

  // Buscar usuarios para agregar como amigos (por username o nombre visible).
  app.get("/users/search", { preHandler: authenticate }, async (request) => {
    const term = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 64) : "";
    if (!term) return [];
    const like = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = db
      .prepare(
        `SELECT * FROM users
         WHERE id != ? AND (username LIKE ? ESCAPE '\\' COLLATE NOCASE OR display_name LIKE ? ESCAPE '\\' COLLATE NOCASE)
         ORDER BY username LIMIT 10`,
      )
      .all(request.user.id, like, like);
    return rows.map(presentUser);
  });

  // Estado propio (online/idle/dnd/invisible) + texto de estado.
  app.patch("/users/me/status", { preHandler: authenticate }, async (request, reply) => {
    const allowed = ["online", "idle", "dnd", "invisible"];
    const before = q.userById.get(request.user.id);
    let status = before.status ?? "online";
    let statusText = before.status_text ?? "";
    if (request.body?.status !== undefined) {
      if (!allowed.includes(request.body.status)) {
        throw httpError(400, "status debe ser online, idle, dnd o invisible");
      }
      status = request.body.status;
    }
    if (request.body?.status_text !== undefined) {
      statusText = optionalString(request.body.status_text, "status_text", { max: 64 }) ?? "";
    }
    db.prepare("UPDATE users SET status = ?, status_text = ? WHERE id = ?").run(status, statusText, request.user.id);
    hub?.broadcastUserStatus?.(request.user.id, status, statusText);
    return reply.send(presentSelfUser(q.userById.get(request.user.id)));
  });

  app.post("/users/:id/friend-request", { preHandler: authenticate }, async (request, reply) => {
    const targetId = parseId(request.params.id, "user id");
    if (targetId === request.user.id) throw httpError(400, "No podés agregarte a vos mismo");
    const target = q.userById.get(targetId);
    if (!target) throw httpError(404, "Usuario no encontrado");
    const [a, b] = friendPair(request.user.id, targetId);
    const existing = db.prepare("SELECT * FROM friendships WHERE user_a = ? AND user_b = ?").get(a, b);
    if (existing?.status === "accepted") throw httpError(409, "Ya son amigos");
    if (existing?.requested_by === request.user.id) throw httpError(409, "Ya le enviaste una solicitud");
    if (existing) {
      // Me había mandado solicitud a mí: devolverle la solicitud = aceptarla.
      db.prepare("UPDATE friendships SET status = 'accepted' WHERE user_a = ? AND user_b = ?").run(a, b);
      hub?.sendToUser(existing.requested_by, "FRIEND_ACCEPTED", { user: presentUser(q.userById.get(request.user.id)) });
      return reply.send({ status: "accepted", user: presentUser(target) });
    }
    db.prepare("INSERT INTO friendships (user_a, user_b, requested_by) VALUES (?, ?, ?)").run(a, b, request.user.id);
    hub?.sendToUser(targetId, "FRIEND_REQUEST", { user: presentUser(q.userById.get(request.user.id)) });
    return reply.code(201).send({ status: "pending", user: presentUser(target) });
  });

  app.post("/users/:id/friend-accept", { preHandler: authenticate }, async (request, reply) => {
    const targetId = parseId(request.params.id, "user id");
    const [a, b] = friendPair(request.user.id, targetId);
    const existing = db.prepare("SELECT * FROM friendships WHERE user_a = ? AND user_b = ?").get(a, b);
    if (!existing || existing.status !== "pending" || existing.requested_by !== targetId) {
      throw httpError(404, "No hay una solicitud pendiente de este usuario");
    }
    db.prepare("UPDATE friendships SET status = 'accepted' WHERE user_a = ? AND user_b = ?").run(a, b);
    hub?.sendToUser(targetId, "FRIEND_ACCEPTED", { user: presentUser(q.userById.get(request.user.id)) });
    return reply.send({ status: "accepted", user: presentUser(q.userById.get(targetId)) });
  });

  app.delete("/users/:id/friend", { preHandler: authenticate }, async (request, reply) => {
    const targetId = parseId(request.params.id, "user id");
    const [a, b] = friendPair(request.user.id, targetId);
    const existing = db.prepare("SELECT * FROM friendships WHERE user_a = ? AND user_b = ?").get(a, b);
    if (!existing) throw httpError(404, "No hay una amistad con este usuario");
    db.prepare("DELETE FROM friendships WHERE user_a = ? AND user_b = ?").run(a, b);
    hub?.sendToUser(targetId, "FRIEND_REMOVED", { user_id: request.user.id });
    return reply.code(204).send();
  });

  // ── Mensajes directos (con un amigo o alguien de un servidor en común) ─────
  function dmPeerOr403(request, peerId) {
    const target = q.userById.get(peerId);
    if (!target) throw httpError(404, "Usuario no encontrado");
    if (peerId === request.user.id) throw httpError(400, "No podés escribirte a vos mismo");
    const shared = db
      .prepare(
        `SELECT 1 AS ok FROM server_members a
         JOIN server_members b ON b.server_id = a.server_id
         WHERE a.user_id = ? AND b.user_id = ? LIMIT 1`,
      )
      .get(request.user.id, peerId);
    if (!areFriends(request.user.id, peerId) && !shared) {
      throw httpError(403, "Solo podés escribirle a un amigo o a alguien de un servidor en común");
    }
    return target;
  }

  function dmRowOr404(id) {
    const row = db.prepare("SELECT * FROM direct_messages WHERE id = ?").get(id);
    if (!row) throw httpError(404, "Mensaje no encontrado");
    return row;
  }

  app.get("/users/me/dm/:peerId", { preHandler: authenticate }, async (request) => {
    const peerId = parseId(request.params.peerId, "user id");
    dmPeerOr403(request, peerId);
    const me = request.user.id;
    const limit = Math.min(Math.max(parseInt(request.query.limit ?? "100", 10) || 100, 1), 200);
    const rows = db
      .prepare(
        `SELECT * FROM direct_messages
         WHERE (from_user_id = ? AND to_user_id = ?)
            OR (from_user_id = ? AND to_user_id = ?)
         ORDER BY id DESC LIMIT ?`,
      )
      .all(me, peerId, peerId, me, limit);
    return rows.reverse().map(presentDm);
  });

  app.post("/users/me/dm/:peerId", { preHandler: authenticate }, async (request, reply) => {
    const peerId = parseId(request.params.peerId, "user id");
    dmPeerOr403(request, peerId);
    const content = requireString(request.body?.content, "content", { max: 2000 });
    let replyToId = null;
    if (request.body?.reply_to_id !== undefined && request.body?.reply_to_id !== null) {
      replyToId = parseId(request.body.reply_to_id, "reply_to_id");
      const orig = db.prepare("SELECT * FROM direct_messages WHERE id = ?").get(replyToId);
      const me = request.user.id;
      const inPair =
        orig &&
        ((orig.from_user_id === me && orig.to_user_id === peerId) ||
          (orig.from_user_id === peerId && orig.to_user_id === me));
      if (!inPair) throw httpError(400, "El mensaje al que respondés no está en esta conversación");
    }
    const info = db
      .prepare("INSERT INTO direct_messages (from_user_id, to_user_id, content, reply_to_id) VALUES (?, ?, ?, ?)")
      .run(request.user.id, peerId, content, replyToId);
    const message = presentDm(dmRowOr404(Number(info.lastInsertRowid)));
    hub?.sendToUser(peerId, "DM_MESSAGE", message);
    hub?.sendToUser(request.user.id, "DM_MESSAGE", message);
    return reply.code(201).send(message);
  });

  app.patch("/users/me/dm/:id", { preHandler: authenticate }, async (request) => {
    const id = parseId(request.params.id, "message id");
    const row = dmRowOr404(id);
    if (row.from_user_id !== request.user.id) throw httpError(403, "Solo el autor puede editar");
    const content = requireString(request.body?.content, "content", { max: 2000 });
    db.prepare("UPDATE direct_messages SET content = ?, edited_at = datetime('now') WHERE id = ?").run(content, id);
    const message = presentDm(dmRowOr404(id));
    hub?.sendToUser(row.to_user_id, "DM_MESSAGE_UPDATE", message);
    hub?.sendToUser(row.from_user_id, "DM_MESSAGE_UPDATE", message);
    return message;
  });

  app.delete("/users/me/dm/:id", { preHandler: authenticate }, async (request, reply) => {
    const id = parseId(request.params.id, "message id");
    const row = dmRowOr404(id);
    if (row.from_user_id !== request.user.id) throw httpError(403, "Solo el autor puede borrar");
    db.prepare("DELETE FROM direct_messages WHERE id = ?").run(id);
    hub?.sendToUser(row.to_user_id, "DM_MESSAGE_DELETE", { id, peer_id: row.from_user_id });
    hub?.sendToUser(row.from_user_id, "DM_MESSAGE_DELETE", { id, peer_id: row.to_user_id });
    return reply.code(204).send();
  });

  app.get("/users/me", { preHandler: authenticate }, async (request) => {
    return presentSelfUser(q.userById.get(request.user.id));
  });

  app.patch("/users/me", { preHandler: authenticate }, async (request, reply) => {
    const displayName = optionalString(request.body?.display_name, "display_name", { max: 64 });
    let nameColor;
    let hasNameColor = false;
    if (request.body?.name_color !== undefined) {
      hasNameColor = true;
      if (request.body.name_color === null) {
        nameColor = null;
      } else if (typeof request.body.name_color === "string" && /^#[0-9a-fA-F]{6}$/.test(request.body.name_color)) {
        nameColor = request.body.name_color.toLowerCase();
      } else {
        throw httpError(400, "name_color debe ser null o un color #RRGGBB");
      }
    }
    if (displayName === undefined && !hasNameColor) throw httpError(400, "Nada para actualizar");

    const before = q.userById.get(request.user.id);
    db.prepare("UPDATE users SET display_name = ?, name_color = ? WHERE id = ?")
      .run(displayName ?? before.display_name, hasNameColor ? nameColor : before.name_color, request.user.id);
    return reply.send(presentSelfUser(q.userById.get(request.user.id)));
  });

  // Foto de perfil: llega ya recortada y achicada desde el front (data URL),
  // se guarda como archivo en el volumen (data/avatars/<id>.<ext>).
  app.patch("/users/me/avatar", { preHandler: authenticate, bodyLimit: 700 * 1024 }, async (request, reply) => {
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(request.body?.data_url || "");
    if (!match) throw httpError(400, "La foto tiene que ser una imagen PNG, JPG o WebP.");
    const buffer = Buffer.from(match[2], "base64");
    if (buffer.length === 0 || buffer.length > 512 * 1024) {
      throw httpError(400, "La imagen es muy grande (máximo 512 KB ya procesada).");
    }
    const dir = avatarsDir();
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir)) {
      if (f.startsWith(`${request.user.id}.`)) rmSync(path.join(dir, f), { force: true });
    }
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const filename = `${request.user.id}.${ext}`;
    writeFileSync(path.join(dir, filename), buffer);
    const avatarUrl = `/avatars/${filename}?v=${Date.now()}`;
    db.prepare("UPDATE users SET avatar_url = ? WHERE id = ?").run(avatarUrl, request.user.id);
    return reply.send(presentSelfUser(q.userById.get(request.user.id)));
  });

  app.delete("/users/me/avatar", { preHandler: authenticate }, async (request, reply) => {
    const dir = avatarsDir();
    try {
      for (const f of readdirSync(dir)) {
        if (f.startsWith(`${request.user.id}.`)) rmSync(path.join(dir, f), { force: true });
      }
    } catch { /* sin carpeta todavía */ }
    db.prepare("UPDATE users SET avatar_url = NULL WHERE id = ?").run(request.user.id);
    return reply.send(presentSelfUser(q.userById.get(request.user.id)));
  });
}
