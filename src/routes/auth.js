import { createHash, randomBytes } from "node:crypto";
import { db, q } from "../db.js";
import { authenticate, checkPassword, hashPassword, httpError, signToken } from "../auth.js";
import { sendPasswordResetEmail } from "../mail.js";
import { presentSelfUser } from "../presenters.js";
import { optionalString, requireString } from "../validate.js";

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function publicBaseUrl(request) {
  if (process.env.APP_PUBLIC_URL) return process.env.APP_PUBLIC_URL.replace(/\/*$/, "");
  const proto = request.headers["x-forwarded-proto"] || request.protocol || "http";
  const host = request.headers["x-forwarded-host"] || request.headers.host || "localhost:3000";
  return `${proto}://${host}`;
}

export function authRoutes(app) {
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

  app.get("/users/me", { preHandler: authenticate }, async (request) => {
    return presentSelfUser(q.userById.get(request.user.id));
  });

  app.patch("/users/me", { preHandler: authenticate }, async (request, reply) => {
    const displayName = optionalString(request.body?.display_name, "display_name", { max: 64 });
    if (displayName === undefined) throw httpError(400, "Nada para actualizar");

    db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName, request.user.id);
    return reply.send(presentSelfUser(q.userById.get(request.user.id)));
  });
}
