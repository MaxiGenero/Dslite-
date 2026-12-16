import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { RealtimeHub } from "./realtime.js";
import { authRoutes } from "./routes/auth.js";
import { serverRoutes } from "./routes/servers.js";
import { channelRoutes } from "./routes/channels.js";
import { messageRoutes } from "./routes/messages.js";
import { rtcRoutes } from "./routes/rtc.js";

export function buildApp() {
  const app = Fastify({
    logger: false,          // sin logs por request: menos CPU/IO
    bodyLimit: 16 * 1024,   // 16 KB alcanza para esta API; rechaza payloads grandes
  });

  app.register(cors, { origin: true });

  // Errores uniformes: { error: "..." } con el statusCode de httpError()
  app.setErrorHandler((err, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) request.log.error(err);
    reply.code(status).send({ error: status >= 500 ? "Error interno del servidor" : err.message });
  });
  // Front compilado (web/dist) servido por el mismo proceso/origen que la API:
  // un solo puerto (3000) para todo, ideal para desplegar o tunelizar.
  // Si no existe el build, no se sirve nada y la raíz responde el JSON de abajo.
  const webDist = process.env.WEB_DIST || path.join(path.dirname(fileURLToPath(import.meta.url)), "../web/dist");
  const webIndex = path.join(webDist, "index.html");
  const servingWeb = existsSync(webIndex);
  const MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
    ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json",
  };
  const API_RE = /^\/(auth|users|servers|channels|messages|rtc|avatars|icons|health|ws)(\/|$)/;

  app.setNotFoundHandler(async (request, reply) => {
    if (servingWeb && request.method === "GET") {
      const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      if (!API_RE.test(pathname)) {
        const filePath = path.join(webDist, pathname);
        if (filePath.startsWith(webDist + path.sep) && existsSync(filePath) && statSync(filePath).isFile()) {
          return reply.type(MIME[path.extname(filePath)] ?? "application/octet-stream").send(createReadStream(filePath));
        }
        // Fallback SPA: rutas del front sin extensión -> index.html
        if (!path.extname(pathname)) return reply.type(MIME[".html"]).send(createReadStream(webIndex));
      }
    }
    return reply.code(404).send({ error: `Ruta no encontrada: ${request.method} ${request.url}` });
  });

  app.get("/health", async () => ({ status: "ok" }));

  // Íconos de servidor (archivos en data/icons del volumen persistente).
  app.get("/icons/:file", async (request, reply) => {
    const file = request.params.file;
    if (!/^\d+\.(png|jpg|jpeg|webp)$/.test(file)) {
      return reply.code(404).send({ error: "Ícono no encontrado" });
    }
    const dir = path.join(path.dirname(process.env.DATABASE_PATH || "data/app.db"), "icons");
    const filePath = path.join(dir, file);
    if (!existsSync(filePath)) return reply.code(404).send({ error: "Ícono no encontrado" });
    const types = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
    return reply
      .type(types[path.extname(file)] ?? "application/octet-stream")
      .header("cache-control", "public, max-age=86400")
      .send(createReadStream(filePath));
  });

  // Fotos de perfil (archivos en data/avatars del volumen persistente).
  const AVATAR_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
  app.get("/avatars/:file", async (request, reply) => {
    const file = request.params.file;
    if (!/^\d+\.(png|jpg|jpeg|webp)$/.test(file)) {
      return reply.code(404).send({ error: "Avatar no encontrado" });
    }
    const dir = path.join(path.dirname(process.env.DATABASE_PATH || "data/app.db"), "avatars");
    const filePath = path.join(dir, file);
    if (!existsSync(filePath)) return reply.code(404).send({ error: "Avatar no encontrado" });
    return reply
      .type(AVATAR_TYPES[path.extname(file)] ?? "application/octet-stream")
      .header("cache-control", "public, max-age=86400")
      .send(createReadStream(filePath));
  });

  // Raíz informativa cuando no hay build del front: sin esto, abrir
  // http://127.0.0.1:3000/ en el navegador devuelve 404 y parece que no arrancó.
  // (Con build presente, esa ruta cae en el fallback SPA de arriba.)
  if (!servingWeb) {
    app.get("/", async () => ({
      name: "DSlite API",
      status: "ok",
      health: "/health",
      auth: { register: "POST /auth/register", login: "POST /auth/login" },
      note: "Esto es solo la API. Compilá el front (cd web && npm run build) o correlo con `npm run dev` en web/.",
    }));
  }

  const hub = new RealtimeHub();
  hub.attach(app.server);

  authRoutes(app, hub);
  serverRoutes(app, hub);
  channelRoutes(app, hub);
  messageRoutes(app, hub);
  rtcRoutes(app);

  return { app, hub };
}
