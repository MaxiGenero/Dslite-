// Prueba del FRONT (puerto 5173) contra la API vía el proxy de Vite.
// Requiere corriendo: API (npm start, :3000) y front (npm run dev en web/, :5173).
// Uso:  npm run smoke:web
import WebSocket from "ws";

const BASE = process.env.BASE || "http://127.0.0.1:5173";
const WS_BASE = BASE.replace(/^http/, "ws");
const suffix = Date.now().toString(36);

function assert(cond, msg) {
  if (!cond) throw new Error("FALLÓ: " + msg);
  console.log("  ✓", msg);
}

async function api(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

try {
  console.log("1) El front sirve la app y la API responde por el proxy");
  const home = await fetch(BASE + "/");
  const html = await home.text();
  assert(home.status === 200 && html.includes("<title>DSlite</title>"), "GET / del front devuelve el HTML de la app");
  const health = await api("GET", "/health");
  assert(health.status === 200 && health.data.status === "ok", "/health (proxied a :3000) responde ok");

  console.log("2) Registro + servidor + canal, todo por el origen del front");
  const reg = await api("POST", "/auth/register", {
    body: { username: `front_${suffix}`, email: `front_${suffix}@test.local`, password: "password123", display_name: "Front Tester" },
  });
  assert(reg.status === 201 && reg.data.token, "registro por el proxy del front");
  const token = reg.data.token;

  const server = await api("POST", "/servers", { token, body: { name: "Servidor Web" } });
  assert(server.status === 201, "crear servidor por el proxy");
  const channels = await api("GET", `/servers/${server.data.id}/channels`, { token });
  const general = channels.data.find((c) => c.name === "general");
  assert(Boolean(general), "canal #general listado");

  console.log("3) WebSocket del front (proxy /ws) + mensaje en tiempo real");
  const events = [];
  const ws = new WebSocket(`${WS_BASE}/ws?token=${token}`);
  ws.on("message", (raw) => events.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
  await new Promise((r) => setTimeout(r, 200));
  assert(events[0]?.type === "READY", "WS vía proxy del front recibe READY");

  const msg = await api("POST", `/channels/${general.id}/messages`, {
    token,
    body: { content: "¡Hola desde el smoke del front!" },
  });
  assert(msg.status === 201, "mensaje creado por REST vía proxy");
  await new Promise((r) => setTimeout(r, 300));
  assert(
    events.some((e) => e.type === "MESSAGE_CREATE" && e.data.id === msg.data.id),
    "el mismo cliente recibió su MESSAGE_CREATE por WS",
  );

  const history = await api("GET", `/channels/${general.id}/messages`, { token });
  assert(history.data.some((m) => m.id === msg.data.id), "el mensaje está en el historial");

  ws.close();
  console.log("\nSMOKE WEB OK — el front y la API se hablan bien por el puerto 5173.");
} catch (err) {
  console.error(`\n${err.message}`);
  console.error("¿Están corriendo la API (:3000) y el front (:5173)?");
  process.exit(1);
}
