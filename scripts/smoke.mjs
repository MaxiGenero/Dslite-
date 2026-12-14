// Prueba end-to-end contra un servidor corriendo (npm start en otra terminal).
// Uso:  BASE=http://127.0.0.1:3000 npm run smoke
import WebSocket from "ws";

const BASE = process.env.BASE || "http://127.0.0.1:3000";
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

console.log("1) Health");
let r = await api("GET", "/health");
assert(r.status === 200 && r.data.status === "ok", "/health responde ok");

console.log("2) Registro de dos usuarios");
const a = await api("POST", "/auth/register", { body: { username: `ana_${suffix}`, password: "password123" } });
assert(a.status === 201 && a.data.token, "ana registrada con token");
const b = await api("POST", "/auth/register", { body: { username: `beto_${suffix}`, password: "password123" } });
assert(b.status === 201 && b.data.token, "beto registrado con token");

const dup = await api("POST", "/auth/register", { body: { username: `ana_${suffix}`, password: "password123" } });
assert(dup.status === 409, "username duplicado → 409");

const badLogin = await api("POST", "/auth/login", { body: { username: `ana_${suffix}`, password: "wrongwrong" } });
assert(badLogin.status === 401, "login con password incorrecta → 401");

console.log("3) Servidor + canal general automático");
const server = await api("POST", "/servers", { token: a.data.token, body: { name: "Mi Comunidad" } });
assert(server.status === 201 && server.data.role === "owner", "ana crea servidor (owner)");
const channels = await api("GET", `/servers/${server.data.id}/channels`, { token: a.data.token });
assert(channels.data.length === 1 && channels.data[0].name === "general", "canal #general creado automáticamente");
const channelId = channels.data[0].id;

const forbidden = await api("GET", `/servers/${server.data.id}/channels`, { token: b.data.token });
assert(forbidden.status === 403, "beto sin membresía → 403");

console.log("4) Invitar miembro + WebSocket");
const invite = await api("POST", `/servers/${server.data.id}/members`, {
  token: a.data.token,
  body: { username: `beto_${suffix}` },
});
assert(invite.status === 201, "ana invita a beto");

const wsEvents = [];
const ws = new WebSocket(`ws://127.0.0.1:3000/ws?token=${b.data.token}`);
ws.on("message", (raw) => wsEvents.push(JSON.parse(raw.toString())));
await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
await new Promise((r) => setTimeout(r, 200));
assert(wsEvents[0]?.type === "READY", "WS conecta y recibe READY");

console.log("5) Mensaje en tiempo real (ana → beto vía WS)");
const msg = await api("POST", `/channels/${channelId}/messages`, {
  token: a.data.token,
  body: { content: "¡Hola, Beto!" },
});
assert(msg.status === 201 && msg.data.content === "¡Hola, Beto!", "mensaje creado por REST");
await new Promise((r) => setTimeout(r, 300));
assert(wsEvents.some((e) => e.type === "MESSAGE_CREATE" && e.data.content === "¡Hola, Beto!"), "beto recibió MESSAGE_CREATE por WS");

console.log("6) Historial, edición y borrado");
const history = await api("GET", `/channels/${channelId}/messages`, { token: b.data.token });
assert(history.data.length === 1, "historial accesible para miembro");
const edited = await api("PATCH", `/messages/${msg.data.id}`, { token: a.data.token, body: { content: "¡Hola, Beto! (editado)" } });
assert(edited.status === 200 && edited.data.edited_at, "autor edita su mensaje");
const del = await api("DELETE", `/messages/${msg.data.id}`, { token: a.data.token });
assert(del.status === 204, "autor borra su mensaje");

console.log("7) Voz: presencia + señalización WebRTC (sin audio real)");
// ana también conecta por WS (beto ya tiene su socket abierto desde el paso 4).
const anaEvents = [];
const anaWs = new WebSocket(`ws://127.0.0.1:3000/ws?token=${a.data.token}`);
anaWs.on("message", (raw) => anaEvents.push(JSON.parse(raw.toString())));
await new Promise((resolve, reject) => { anaWs.on("open", resolve); anaWs.on("error", reject); });
await new Promise((r) => setTimeout(r, 200));
const anaClientId = anaEvents[0]?.data?.client_id;
assert(anaEvents[0]?.type === "READY" && anaClientId, "ana conecta por WS y recibe su client_id");
const betoClientId = wsEvents[0]?.data?.client_id;
assert(betoClientId, "beto tiene su client_id del READY");

const voiceCh = await api("POST", `/servers/${server.data.id}/channels`, {
  token: a.data.token,
  body: { name: "Lounge", type: "voice" },
});
assert(voiceCh.status === 201 && voiceCh.data.type === "voice", "ana crea canal de voz");
const voiceMsg = await api("POST", `/channels/${voiceCh.data.id}/messages`, {
  token: a.data.token,
  body: { content: "esto no va" },
});
assert(voiceMsg.status === 400, "los canales de voz no aceptan mensajes de texto");

const join = (sock, userIdRef) => sock.send(JSON.stringify({
  type: "VOICE_JOIN",
  data: { server_id: server.data.id, channel_id: voiceCh.data.id },
}));
join(anaWs);
await new Promise((r) => setTimeout(r, 250));
assert(
  anaEvents.some((e) => e.type === "VOICE_STATE" && e.data.joined && e.data.client_id === anaClientId),
  "ana entra al canal de voz y se anuncia (VOICE_STATE)",
);

join(ws);
await new Promise((r) => setTimeout(r, 300));
assert(
  wsEvents.some((e) => e.type === "VOICE_PEERS" && e.data.peers.some((p) => p.client_id === anaClientId)),
  "beto recibe VOICE_PEERS con ana adentro",
);
assert(
  anaEvents.some((e) => e.type === "VOICE_STATE" && e.data.joined && e.data.client_id === betoClientId),
  "ana ve que beto entró al canal de voz",
);

anaWs.send(JSON.stringify({
  type: "SIGNAL",
  data: { to_client_id: betoClientId, kind: "ice", payload: { candidate: "fake-candidate" } },
}));
await new Promise((r) => setTimeout(r, 300));
assert(
  wsEvents.some((e) => e.type === "SIGNAL" && e.data.from_client_id === anaClientId && e.data.kind === "ice"),
  "la señalización de ana llega a beto (mismo canal de voz)",
);

anaWs.send(JSON.stringify({
  type: "SIGNAL",
  data: { to_client_id: 999999, kind: "ice", payload: { candidate: "a-la-nada" } },
}));
await new Promise((r) => setTimeout(r, 200));
assert(
  !anaEvents.some((e) => e.type === "SIGNAL") && !wsEvents.some((e) => e.data?.payload?.candidate === "a-la-nada"),
  "señalizar a un client_id inexistente no rompe nada ni se entrega mal",
);

ws.send(JSON.stringify({ type: "VOICE_LEAVE", data: {} }));
await new Promise((r) => setTimeout(r, 300));
assert(
  anaEvents.some((e) => e.type === "VOICE_STATE" && !e.data.joined && e.data.client_id === betoClientId),
  "ana ve que beto salió del canal de voz",
);

// Una sola sesión de voz por usuario: si ana entra desde otro socket,
// el servidor expulsa al primero (si no, se escucha a sí misma).
const anaWs2 = new WebSocket(`ws://127.0.0.1:3000/ws?token=${a.data.token}`);
await new Promise((resolve, reject) => { anaWs2.on("open", resolve); anaWs2.on("error", reject); });
await new Promise((r) => setTimeout(r, 200));
anaWs2.send(JSON.stringify({
  type: "VOICE_JOIN",
  data: { server_id: server.data.id, channel_id: voiceCh.data.id },
}));
await new Promise((r) => setTimeout(r, 300));
assert(
  anaEvents.some((e) => e.type === "VOICE_ERROR" && e.data.kicked === true),
  "la segunda sesión de ana expulsa a la primera de la voz",
);
assert(
  wsEvents.some((e) => e.type === "VOICE_STATE" && !e.data.joined && e.data.client_id === anaClientId),
  "beto ve salir la sesión vieja de ana",
);
anaWs2.close();

ws.send(JSON.stringify({
  type: "TYPING",
  data: { server_id: server.data.id, channel_id: channelId },
}));
await new Promise((r) => setTimeout(r, 300));
assert(
  anaEvents.some((e) => e.type === "TYPING" && e.data.client_id === betoClientId && e.data.channel_id === channelId),
  "ana recibe el TYPING de beto (relay a los miembros)",
);

console.log("8) Invitación a canal de voz + llamada directa entre usuarios");
const outsider = await api("POST", "/auth/register", { body: { username: `outsider_${suffix}`, password: "password123" } });
const outEvents = [];
const outWs = new WebSocket(`ws://127.0.0.1:3000/ws?token=${outsider.data.token}`);
outWs.on("message", (raw) => outEvents.push(JSON.parse(raw.toString())));
await new Promise((resolve, reject) => { outWs.on("open", resolve); outWs.on("error", reject); });
await new Promise((r) => setTimeout(r, 200));

anaWs.send(JSON.stringify({ type: "VOICE_INVITE", data: { to_user_id: b.data.user.id, server_id: server.data.id, channel_id: voiceCh.data.id } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  wsEvents.some((e) => e.type === "VOICE_INVITE" && e.data.channel_name === "Lounge" && e.data.from_user_id === a.data.user.id),
  "beto recibe la invitación al canal de voz Lounge",
);

anaWs.send(JSON.stringify({ type: "VOICE_INVITE", data: { to_user_id: outsider.data.user.id, server_id: server.data.id, channel_id: voiceCh.data.id } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  !outEvents.some((e) => e.type === "VOICE_INVITE"),
  "un usuario que no es miembro NO recibe la invitación",
);

anaWs.send(JSON.stringify({ type: "DM_CALL", data: { to_user_id: b.data.user.id, call_id: "smoke-dm-1" } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  wsEvents.some((e) => e.type === "DM_CALL" && e.data.call_id === "smoke-dm-1" && e.data.from_user_id === a.data.user.id),
  "beto recibe la llamada directa de ana",
);

anaWs.send(JSON.stringify({ type: "DM_SIGNAL", data: { to_user_id: b.data.user.id, call_id: "smoke-dm-1", kind: "offer", payload: { type: "offer", sdp: "fake" } } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  wsEvents.some((e) => e.type === "DM_SIGNAL" && e.data.kind === "offer" && e.data.call_id === "smoke-dm-1"),
  "la señalización de la llamada directa llega a beto",
);

anaWs.send(JSON.stringify({ type: "DM_HANGUP", data: { to_user_id: b.data.user.id, call_id: "smoke-dm-1", reason: "ended" } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  wsEvents.some((e) => e.type === "DM_ENDED" && e.data.call_id === "smoke-dm-1"),
  "beto se entera de que la llamada directa terminó",
);

console.log("9) Servidores públicos: descubrir y unirse sin invitación");
const pubName = `Plaza Publica ${suffix}`;
const pub = await api("POST", "/servers", { token: a.data.token, body: { name: pubName, is_public: true } });
assert(pub.status === 201 && pub.data.is_public === true, "ana crea un servidor público");

const searchQ = encodeURIComponent(pubName);
const found = await api("GET", `/servers/discover?search=${searchQ}`, { token: b.data.token });
assert(
  found.data.some((s) => s.id === pub.data.id && s.member_count === 1),
  "beto encuentra el servidor público buscando (con conteo de miembros)",
);
const foundOut = await api("GET", `/servers/discover?search=${searchQ}`, { token: outsider.data.token });
assert(foundOut.data.some((s) => s.id === pub.data.id), "un usuario ajeno también lo ve en Descubrir");

const joined = await api("POST", `/servers/${pub.data.id}/join`, { token: b.data.token, body: {} });
assert(joined.status === 201 && joined.data.role === "member", "beto se une sin invitación");
const joinedAgain = await api("POST", `/servers/${pub.data.id}/join`, { token: b.data.token, body: {} });
assert(joinedAgain.status === 409, "unirse dos veces → 409");
const foundAfter = await api("GET", `/servers/discover?search=${searchQ}`, { token: b.data.token });
assert(!foundAfter.data.some((s) => s.id === pub.data.id), "ya siendo miembro, no aparece en Descubrir");

const madePrivate = await api("PATCH", `/servers/${pub.data.id}`, { token: a.data.token, body: { is_public: false } });
assert(madePrivate.status === 200 && madePrivate.data.is_public === false, "ana vuelve el servidor privado");
const foundPrivate = await api("GET", `/servers/discover?search=${searchQ}`, { token: outsider.data.token });
assert(!foundPrivate.data.some((s) => s.id === pub.data.id), "al pasarlo a privado desaparece de Descubrir");
const joinPrivate = await api("POST", `/servers/${pub.data.id}/join`, { token: outsider.data.token, body: {} });
assert(joinPrivate.status === 403, "unirse a un servidor privado sin invitación → 403");

console.log("10) Restablecer contraseña con código de recuperación");
const resetUsername = `reset_${suffix}`;
const regReset = await api("POST", "/auth/register", { body: { username: resetUsername, password: "password123" } });
assert(regReset.status === 201 && regReset.data.recovery_code, "el registro devuelve el código de recuperación (una vez)");
const wrongCode = await api("POST", "/auth/reset-password", {
  body: { username: resetUsername, recovery_code: "XXXXX-XXXXX-XXXXX-XXXXX", new_password: "nuevaclave123" },
});
assert(wrongCode.status === 401, "código incorrecto → 401");
const resetOk = await api("POST", "/auth/reset-password", {
  body: { username: resetUsername, recovery_code: regReset.data.recovery_code, new_password: "nuevaclave123" },
});
assert(resetOk.status === 200 && resetOk.data.recovery_code && resetOk.data.recovery_code !== regReset.data.recovery_code, "con el código correcto cambia la clave y rota el código");
const loginOld = await api("POST", "/auth/login", { body: { username: resetUsername, password: "password123" } });
assert(loginOld.status === 401, "la contraseña vieja ya no entra");
const loginNew = await api("POST", "/auth/login", { body: { username: resetUsername, password: "nuevaclave123" } });
assert(loginNew.status === 200 && loginNew.data.token, "la contraseña nueva entra");
const reuseOld = await api("POST", "/auth/reset-password", {
  body: { username: resetUsername, recovery_code: regReset.data.recovery_code, new_password: "otraclave456" },
});
assert(reuseOld.status === 401, "el código viejo no sirve dos veces");
const regen = await api("PATCH", "/users/me/recovery-code", { token: loginNew.data.token, body: { password: "nuevaclave123" } });
assert(regen.status === 200 && regen.data.recovery_code, "logueado regenera su código confirmando la contraseña");
const resetAgain = await api("POST", "/auth/reset-password", {
  body: { username: resetUsername, recovery_code: regen.data.recovery_code, new_password: "otraclave456" },
});
assert(resetAgain.status === 200, "el código regenerado también restablece");

console.log("11) Configuración WebRTC (STUN/TURN)");
const rtcAnon = await api("GET", "/rtc/config");
assert(rtcAnon.status === 401, "sin login no se entregan los servidores ICE (protege las credenciales TURN)");
const rtc = await api("GET", "/rtc/config", { token: a.data.token });
assert(
  rtc.status === 200 && Array.isArray(rtc.data.ice_servers) && rtc.data.ice_servers.some((s) => [].concat(s.urls).some((u) => u.startsWith("stun:"))),
  "logueado recibe la lista de servidores ICE (al menos un STUN)",
);

outWs.close();
anaWs.close();
ws.close();
console.log("\nSMOKE OK — la API funciona de punta a punta.");
