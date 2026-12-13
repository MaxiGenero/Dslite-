import { buildApp } from "./app.js";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1"; // por defecto solo local; HOST=0.0.0.0 para exponer en la red

const { app } = buildApp();

try {
  await app.listen({ port: PORT, host: HOST });
  console.log(`Discord-Lite API escuchando en http://${HOST}:${PORT}  (WS: ws://${HOST}:${PORT}/ws)`);
} catch (err) {
  console.error(err);
  process.exit(1);
}
