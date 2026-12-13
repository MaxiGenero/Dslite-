import { randomBytes } from "node:crypto";
import { db, q } from "../db.js";
import { authenticate, checkPassword, hashPassword, httpError, signToken } from "../auth.js";
import { presentUser } from "../presenters.js";
import { optionalString, requireString } from "../validate.js";

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

// Código de recuperación: se muestra una sola vez al registrarse y se guarda
// hasheado igual que la contraseña. Permite restablecerla sin email.
function generateRecoveryCode() {
  const raw = randomBytes(10).toString("hex").toUpperCase(); // 20 caracteres
  return [0, 1, 2, 3].map((i) => raw.slice(i * 5, i * 5 + 5)).join("-");
}
function normalizeRecovery(code) {
  return String(code).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

export function authRoutes(app) {
  app.post("/auth/register", async (request, reply) => {
    const username = requireString(request.body?.username, "username");
    const password = request.body?.password;
    const displayName = optionalString(request.body?.display_name, "display_name", { max: 64 });

    if (!USERNAME_RE.test(username)) {
      throw httpError(400, "username: 3-32 caracteres (letras, números, _ . -)");
    }
    if (typeof password !== "string" || password.length < 8) {
      throw httpError(400, "password debe tener al menos 8 caracteres");
    }
    if (q.userByUsername.get(username)) throw httpError(409, "El username ya existe");

    const { salt, hash } = hashPassword(password);
    const recoveryCode = generateRecoveryCode();
    const rec = hashPassword(normalizeRecovery(recoveryCode));
    const info = db
      .prepare("INSERT INTO users (username, display_name, password_hash, salt, recovery_hash, recovery_salt) VALUES (?, ?, ?, ?, ?, ?)")
      .run(username, displayName || username, hash, salt, rec.hash, rec.salt);
    const user = q.userById.get(Number(info.lastInsertRowid));

    // recovery_code va en texto plano SOLO en esta respuesta: guardalo, no se repite.
    return reply.code(201).send({ user: presentUser(user), token: signToken(user), recovery_code: recoveryCode });
  });

  app.post("/auth/login", async (request, reply) => {
    const username = requireString(request.body?.username, "username");
    const password = request.body?.password;
    if (typeof password !== "string" || !password) throw httpError(400, "password es requerida");

    const user = q.userByUsername.get(username);
    // Mismo mensaje exista o no el usuario (no filtrar qué usernames existen).
    if (!user || !checkPassword(password, user.salt, user.password_hash)) {
      throw httpError(401, "Credenciales inválidas");
    }
    return reply.send({ user: presentUser(user), token: signToken(user) });
  });

  // Restablecer la contraseña con el código de recuperación (rota el código:
  // devuelve uno nuevo para la próxima vez).
  app.post("/auth/reset-password", async (request, reply) => {
    const username = requireString(request.body?.username, "username");
    const recoveryCode = requireString(request.body?.recovery_code, "recovery_code");
    const newPassword = request.body?.new_password;
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      throw httpError(400, "new_password debe tener al menos 8 caracteres");
    }
    const user = q.userByUsername.get(username);
    if (!user || !user.recovery_hash ||
        !checkPassword(normalizeRecovery(recoveryCode), user.recovery_salt, user.recovery_hash)) {
      throw httpError(401, "Código de recuperación inválido");
    }
    const { salt, hash } = hashPassword(newPassword);
    const nextRecoveryCode = generateRecoveryCode();
    const rec = hashPassword(normalizeRecovery(nextRecoveryCode));
    db.prepare("UPDATE users SET password_hash = ?, salt = ?, recovery_hash = ?, recovery_salt = ? WHERE id = ?")
      .run(hash, salt, rec.hash, rec.salt, user.id);
    return reply.send({ recovery_code: nextRecoveryCode });
  });

  app.get("/users/me", { preHandler: authenticate }, async (request) => {
    return presentUser(q.userById.get(request.user.id));
  });

  app.patch("/users/me", { preHandler: authenticate }, async (request, reply) => {
    const displayName = optionalString(request.body?.display_name, "display_name", { max: 64 });
    if (displayName === undefined) throw httpError(400, "Nada para actualizar");

    db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName, request.user.id);
    return reply.send(presentUser(q.userById.get(request.user.id)));
  });

  // Generar un código de recuperación nuevo (hay que estar logueado y
  // confirmar la contraseña actual). Sirve también a cuentas viejas.
  app.patch("/users/me/recovery-code", { preHandler: authenticate }, async (request, reply) => {
    const password = request.body?.password;
    const user = q.userByUsername.get(request.user.username);
    if (!user || typeof password !== "string" || !checkPassword(password, user.salt, user.password_hash)) {
      throw httpError(401, "Contraseña incorrecta");
    }
    const recoveryCode = generateRecoveryCode();
    const rec = hashPassword(normalizeRecovery(recoveryCode));
    db.prepare("UPDATE users SET recovery_hash = ?, recovery_salt = ? WHERE id = ?")
      .run(rec.hash, rec.salt, user.id);
    return reply.send({ recovery_code: recoveryCode });
  });
}
