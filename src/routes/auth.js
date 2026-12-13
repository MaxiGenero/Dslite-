import { db, q } from "../db.js";
import { authenticate, checkPassword, hashPassword, httpError, signToken } from "../auth.js";
import { presentUser } from "../presenters.js";
import { optionalString, requireString } from "../validate.js";

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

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
    const info = db
      .prepare("INSERT INTO users (username, display_name, password_hash, salt) VALUES (?, ?, ?, ?)")
      .run(username, displayName || username, hash, salt);
    const user = q.userById.get(Number(info.lastInsertRowid));

    return reply.code(201).send({ user: presentUser(user), token: signToken(user) });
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

  app.get("/users/me", { preHandler: authenticate }, async (request) => {
    return presentUser(q.userById.get(request.user.id));
  });

  app.patch("/users/me", { preHandler: authenticate }, async (request, reply) => {
    const displayName = optionalString(request.body?.display_name, "display_name", { max: 64 });
    if (displayName === undefined) throw httpError(400, "Nada para actualizar");

    db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName, request.user.id);
    return reply.send(presentUser(q.userById.get(request.user.id)));
  });
}
