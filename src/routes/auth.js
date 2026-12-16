import { readdirSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { db, q } from "../db.js";
import { authenticate, checkPassword, hashPassword, httpError, signToken } from "../auth.js";
import { sendPasswordResetEmail } from "../mail.js";
import { presentSelfUser, presentUser } from "../presenters.js";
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
             u.id AS friend_id, u.username, u.display_name, u.avatar_url, u.name_color, u.created_at AS friend_created_at
      FROM friendships f
      JOIN users u ON u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
      WHERE f.user_a = ? OR f.user_b = ?
      ORDER BY f.created_at DESC`).all(request.user.id, request.user.id, request.user.id);
    return rows.map((r) => ({
      user: presentUser({
        id: r.friend_id, username: r.username, display_name: r.display_name,
        avatar_url: r.avatar_url, name_color: r.name_color, created_at: r.friend_created_at,
      }),
      status: r.status,
      requested_by: r.requested_by,
    }));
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
