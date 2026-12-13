// Auth sin dependencias: scrypt (de node:crypto) para contraseñas
// y JWT HS256 firmado a mano. Para producción, JWT_SECRET debe ser
// un secreto largo y propio.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const SECRET = process.env.JWT_SECRET || "dev-only-change-me-in-production";
const TTL_SECONDS = 7 * 24 * 60 * 60; // 7 días

const b64url = (buf) => Buffer.from(buf).toString("base64url");

export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

export function checkPassword(password, salt, expectedHash) {
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function signToken(user) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({ sub: user.id, username: user.username, iat: now, exp: now + TTL_SECONDS }),
  );
  const sig = createHmac("sha256", SECRET).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

// Devuelve el payload si la firma y la expiración son válidas, o null.
export function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = createHmac("sha256", SECRET).update(`${header}.${payload}`).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

export function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

// Pre-handler de Fastify: exige header "Authorization: Bearer <token>".
// OJO: debe ser `async`. Fastify trata las funciones preHandler no-async
// como callback-style (espera que llamen a `done()`) y la request cuelga.
export async function authenticate(request) {
  const header = request.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const payload = verifyToken(token);
  if (!payload) throw httpError(401, "Token inválido o ausente");
  request.user = { id: payload.sub, username: payload.username };
}
