// Prueba end-to-end contra un servidor corriendo (npm start en otra terminal).
// Uso:  BASE=http://127.0.0.1:3000 npm run smoke
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";

const BASE = process.env.BASE || "http://127.0.0.1:3000";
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

console.log("1) Health");
let r = await api("GET", "/health");
assert(r.status === 200 && r.data.status === "ok", "/health responde ok");

console.log("2) Registro de dos usuarios");
const a = await api("POST", "/auth/register", { body: { username: `ana_${suffix}`, email: `ana_${suffix}@test.local`, password: "password123" } });
assert(a.status === 201 && a.data.token, "ana registrada con token");
const b = await api("POST", "/auth/register", { body: { username: `beto_${suffix}`, email: `beto_${suffix}@test.local`, password: "password123" } });
assert(b.status === 201 && b.data.token, "beto registrado con token");

const dup = await api("POST", "/auth/register", { body: { username: `ana_${suffix}`, email: `ana_${suffix}@test.local`, password: "password123" } });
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
const ws = new WebSocket(`${WS_BASE}/ws?token=${b.data.token}`);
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
const anaWs = new WebSocket(`${WS_BASE}/ws?token=${a.data.token}`);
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
const anaWs2 = new WebSocket(`${WS_BASE}/ws?token=${a.data.token}`);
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
const outsider = await api("POST", "/auth/register", { body: { username: `outsider_${suffix}`, email: `outsider_${suffix}@test.local`, password: "password123" } });
const outEvents = [];
const outWs = new WebSocket(`${WS_BASE}/ws?token=${outsider.data.token}`);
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

console.log("10) Restablecer contraseña por link al email");
const resetUsername = `reset_${suffix}`;
const resetEmail = `${resetUsername}@test.local`;
const regReset = await api("POST", "/auth/register", { body: { username: resetUsername, email: resetEmail, password: "password123" } });
assert(
  regReset.status === 201 && regReset.data.user.email === resetEmail && !("recovery_code" in regReset.data),
  "registro con email único (sin código de recuperación)",
);
const dupEmail = await api("POST", "/auth/register", {
  body: { username: `otro_${suffix}`, email: resetEmail.toUpperCase(), password: "password123" },
});
assert(dupEmail.status === 409, "email duplicado sin importar mayúsculas → 409");
const dupUser = await api("POST", "/auth/register", {
  body: { username: resetUsername.toUpperCase(), email: `otro_${suffix}@test.local`, password: "password123" },
});
assert(dupUser.status === 409, "username duplicado sin importar mayúsculas → 409");

const forgotUnknown = await api("POST", "/auth/forgot-password", { body: { email: `nadie_${suffix}@test.local` } });
assert(forgotUnknown.status === 200, "forgot con email inexistente responde igual (no filtra cuentas)");
const forgot = await api("POST", "/auth/forgot-password", { body: { email: resetEmail } });
assert(forgot.status === 200, "forgot con email real genera el link");

// Sin SMTP configurado, el mail queda en el outbox local (fallback de desarrollo).
const DB_PATH = process.env.DATABASE_PATH || path.join(process.cwd(), "data", "app.db");
function tokenFromLatestEmail() {
  const outbox = path.join(path.dirname(DB_PATH), "dev-outbox");
  assert(existsSync(outbox), `el servidor genero el outbox en ${outbox}`);
  const file = readdirSync(outbox).filter((f) => f.endsWith(".eml")).sort().pop();
  const eml = readFileSync(path.join(outbox, file), "utf8");
  const m = eml.match(/token=([A-Za-z0-9_-]+)/);
  assert(!!m, "el email (outbox) contiene el link con token");
  return decodeURIComponent(m[1]);
}
const resetToken = tokenFromLatestEmail();

const wrongToken = await api("POST", "/auth/reset-password", { body: { token: "basura", new_password: "nuevaclave123" } });
assert(wrongToken.status === 401, "token incorrecto → 401");
const resetOk = await api("POST", "/auth/reset-password", { body: { token: resetToken, new_password: "nuevaclave123" } });
assert(resetOk.status === 200, "el link del mail restablece la contraseña");
const loginOld = await api("POST", "/auth/login", { body: { username: resetUsername, password: "password123" } });
assert(loginOld.status === 401, "la contraseña vieja ya no entra");
const loginNew = await api("POST", "/auth/login", { body: { username: resetUsername, password: "nuevaclave123" } });
assert(loginNew.status === 200 && loginNew.data.token, "la contraseña nueva entra");
const reuseToken = await api("POST", "/auth/reset-password", { body: { token: resetToken, new_password: "otraclave456" } });
assert(reuseToken.status === 401, "el link no sirve dos veces");

await api("POST", "/auth/forgot-password", { body: { email: resetEmail } });
const token2 = tokenFromLatestEmail();
const dbx = new DatabaseSync(DB_PATH);
dbx.prepare("UPDATE password_resets SET expires_at = '2000-01-01T00:00:00.000Z' WHERE token_hash = ?")
  .run(createHash("sha256").update(token2).digest("hex"));
dbx.close();
const expiredReset = await api("POST", "/auth/reset-password", { body: { token: token2, new_password: "otraclave456" } });
assert(expiredReset.status === 401, "link vencido (1 h) → 401");

console.log("12) Foto de perfil y color de nombre");
const png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const av = await api("PATCH", "/users/me/avatar", { token: loginNew.data.token, body: { data_url: png1x1 } });
assert(av.status === 200 && av.data.avatar_url?.startsWith("/avatars/"), "sube la foto y el usuario queda con avatar_url");
const avRes = await fetch(BASE + av.data.avatar_url);
assert(avRes.status === 200 && (avRes.headers.get("content-type") || "").includes("image/png"), "el avatar se sirve por /avatars/<archivo>");
const badColor = await api("PATCH", "/users/me", { token: loginNew.data.token, body: { name_color: "rojo" } });
assert(badColor.status === 400, "color invalido → 400");
const colored = await api("PATCH", "/users/me", { token: loginNew.data.token, body: { name_color: "#FF8800" } });
assert(colored.status === 200 && colored.data.name_color === "#ff8800", "guarda el color del nombre (normalizado)");
const meColor = await api("GET", "/users/me", { token: loginNew.data.token });
assert(meColor.data.name_color === "#ff8800" && !!meColor.data.avatar_url, "me devuelve avatar y color persistidos");
const removeAv = await api("DELETE", "/users/me/avatar", { token: loginNew.data.token });
assert(removeAv.status === 200 && removeAv.data.avatar_url === null, "quitar la foto deja avatar_url en null");

console.log("13) Icono de servidor y borrado por el owner");
const iconSrv = await api("POST", "/servers", { token: loginNew.data.token, body: { name: `IconSrv ${suffix}` } });
assert(iconSrv.status === 201 && !iconSrv.data.icon_url, "servidor creado sin icono");
const iconByNonMember = await api("PATCH", `/servers/${iconSrv.data.id}/icon`, { token: b.data.token, body: { data_url: png1x1 } });
assert(iconByNonMember.status === 403, "un no-miembro no puede cambiar el icono → 403");
const iconSet = await api("PATCH", `/servers/${iconSrv.data.id}/icon`, { token: loginNew.data.token, body: { data_url: png1x1 } });
assert(iconSet.status === 200 && iconSet.data.icon_url?.startsWith(`/icons/${iconSrv.data.id}.`), "el owner sube el icono del servidor");
const iconFile = iconSet.data.icon_url.split("?")[0];
const iconRes = await fetch(BASE + iconSet.data.icon_url);
assert(iconRes.status === 200 && (iconRes.headers.get("content-type") || "").includes("image/png"), "el icono se sirve por /icons/<archivo>");
const iconRemoved = await api("DELETE", `/servers/${iconSrv.data.id}/icon`, { token: loginNew.data.token });
assert(iconRemoved.status === 200 && iconRemoved.data.icon_url === null, "quitar el icono deja icon_url en null");
const iconGone = await fetch(BASE + iconFile);
assert(iconGone.status === 404, "el archivo del icono ya no se sirve");
await api("PATCH", `/servers/${iconSrv.data.id}/icon`, { token: loginNew.data.token, body: { data_url: png1x1 } });
const delSrv = await api("DELETE", `/servers/${iconSrv.data.id}`, { token: loginNew.data.token });
assert(delSrv.status === 204, "el owner borra el servidor → 204");
const listAfterDel = await api("GET", "/servers", { token: loginNew.data.token });
assert(!listAfterDel.data.some((s) => s.id === iconSrv.data.id), "el servidor borrado ya no aparece en la lista");

console.log("14) Permisos por servidor: roles, mover de voz y silencio forzado");
const ownU = await api("POST", "/auth/register", { body: { username: `permowner_${suffix}`, email: `permowner_${suffix}@test.local`, password: "password123" } });
const admU = await api("POST", "/auth/register", { body: { username: `permadmin_${suffix}`, email: `permadmin_${suffix}@test.local`, password: "password123" } });
const usrU = await api("POST", "/auth/register", { body: { username: `permuser_${suffix}`, email: `permuser_${suffix}@test.local`, password: "password123" } });
const srv14 = await api("POST", "/servers", { token: ownU.data.token, body: { name: `Permisos ${suffix}` } });
await api("POST", `/servers/${srv14.data.id}/members`, { token: ownU.data.token, body: { username: admU.data.user.username } });
await api("POST", `/servers/${srv14.data.id}/members`, { token: ownU.data.token, body: { username: usrU.data.user.username } });
const vch1 = await api("POST", `/servers/${srv14.data.id}/channels`, { token: ownU.data.token, body: { name: "Sala Uno", type: "voice" } });
const vch2 = await api("POST", `/servers/${srv14.data.id}/channels`, { token: ownU.data.token, body: { name: "Sala Dos", type: "voice" } });

const promoteFail = await api("PATCH", `/servers/${srv14.data.id}/members/${usrU.data.user.id}/role`, { token: usrU.data.token, body: { role: "admin" } });
assert(promoteFail.status === 403, "un usuario comun no puede designar administradores → 403");
const promote = await api("PATCH", `/servers/${srv14.data.id}/members/${admU.data.user.id}/role`, { token: ownU.data.token, body: { role: "admin" } });
assert(promote.status === 200 && promote.data.role === "admin", "el propietario designa administrador");
const badRole = await api("PATCH", `/servers/${srv14.data.id}/members/${usrU.data.user.id}/role`, { token: ownU.data.token, body: { role: "superadmin" } });
assert(badRole.status === 400, "rol invalido → 400");
const demoteOwner = await api("PATCH", `/servers/${srv14.data.id}/members/${ownU.data.user.id}/role`, { token: ownU.data.token, body: { role: "member" } });
assert(demoteOwner.status === 403, "no se puede cambiar el rol del propietario → 403");
const admPromotes = await api("PATCH", `/servers/${srv14.data.id}/members/${usrU.data.user.id}/role`, { token: admU.data.token, body: { role: "admin" } });
assert(admPromotes.status === 200 && admPromotes.data.role === "admin", "un administrador tambien puede designar administradores");
const admMuteAdmin = await api("POST", `/servers/${srv14.data.id}/members/${usrU.data.user.id}/voice-mute`, { token: admU.data.token, body: { muted: true } });
assert(admMuteAdmin.status === 403, "un administrador no puede silenciar a otro administrador → 403");

const own14Events = [];
const ownWs14 = new WebSocket(`${WS_BASE}/ws?token=${ownU.data.token}`);
ownWs14.on("message", (raw) => own14Events.push(JSON.parse(raw.toString())));
await new Promise((resolve, reject) => { ownWs14.on("open", resolve); ownWs14.on("error", reject); });
const usr14Events = [];
const usrWs14 = new WebSocket(`${WS_BASE}/ws?token=${usrU.data.token}`);
usrWs14.on("message", (raw) => usr14Events.push(JSON.parse(raw.toString())));
await new Promise((resolve, reject) => { usrWs14.on("open", resolve); usrWs14.on("error", reject); });
await new Promise((r) => setTimeout(r, 250));
for (const sock of [ownWs14, usrWs14]) {
  sock.send(JSON.stringify({ type: "VOICE_JOIN", data: { server_id: srv14.data.id, channel_id: vch1.data.id } }));
}
await new Promise((r) => setTimeout(r, 350));

const moveRes = await api("POST", `/servers/${srv14.data.id}/members/${usrU.data.user.id}/move-voice`, { token: ownU.data.token, body: { channel_id: vch2.data.id } });
assert(moveRes.status === 200, "el propietario mueve al usuario a otro canal de voz");
await new Promise((r) => setTimeout(r, 350));
assert(
  usr14Events.some((e) => e.type === "VOICE_MOVED" && e.data.channel_id === vch2.data.id),
  "el usuario movido recibe VOICE_MOVED al canal nuevo",
);
assert(
  own14Events.some((e) => e.type === "VOICE_STATE" && e.data.user_id === usrU.data.user.id && !e.data.joined && e.data.channel_id === vch1.data.id),
  "el resto ve que el usuario salio del canal anterior",
);

const muteRes = await api("POST", `/servers/${srv14.data.id}/members/${usrU.data.user.id}/voice-mute`, { token: ownU.data.token, body: { muted: true } });
assert(muteRes.status === 200 && muteRes.data.muted === true, "el propietario lo silencia por la fuerza");
await new Promise((r) => setTimeout(r, 300));
assert(
  usr14Events.some((e) => e.type === "VOICE_FORCE_MUTE" && e.data.muted === true),
  "el usuario recibe la orden de silenciarse",
);
assert(
  own14Events.some((e) => e.type === "VOICE_MUTE_STATE" && e.data.user_id === usrU.data.user.id && e.data.muted === true),
  "el canal se entera del silencio (VOICE_MUTE_STATE)",
);
const unmuteRes = await api("POST", `/servers/${srv14.data.id}/members/${usrU.data.user.id}/voice-mute`, { token: ownU.data.token, body: { muted: false } });
assert(unmuteRes.status === 200 && unmuteRes.data.muted === false, "el propietario lo reactiva");
await new Promise((r) => setTimeout(r, 300));
assert(
  usr14Events.some((e) => e.type === "VOICE_FORCE_MUTE" && e.data.muted === false),
  "el usuario puede volver a hablar",
);
ownWs14.close();
usrWs14.close();

console.log("15) Yell: permiso por servidor y alcance a todos los canales");
const yellerU = await api("POST", "/auth/register", { body: { username: `yeller_${suffix}`, email: `yeller_${suffix}@test.local`, password: "password123" } });
const nopermU = await api("POST", "/auth/register", { body: { username: `noperm_${suffix}`, email: `noperm_${suffix}@test.local`, password: "password123" } });
await api("POST", `/servers/${srv14.data.id}/members`, { token: ownU.data.token, body: { username: yellerU.data.user.username } });
await api("POST", `/servers/${srv14.data.id}/members`, { token: ownU.data.token, body: { username: nopermU.data.user.username } });
const grantFail = await api("PATCH", `/servers/${srv14.data.id}/members/${yellerU.data.user.id}/yell`, { token: yellerU.data.token, body: { can_yell: true } });
assert(grantFail.status === 403, "un usuario comun no puede otorgarse yell → 403");
const grantYell = await api("PATCH", `/servers/${srv14.data.id}/members/${yellerU.data.user.id}/yell`, { token: ownU.data.token, body: { can_yell: true } });
assert(grantYell.status === 200 && grantYell.data.can_yell === true, "el propietario otorga el permiso de yell");
const badYellBody = await api("PATCH", `/servers/${srv14.data.id}/members/${yellerU.data.user.id}/yell`, { token: ownU.data.token, body: { can_yell: "si" } });
assert(badYellBody.status === 400, "can_yell no boolean → 400");

async function openSocket(token, events) {
  const sock = new WebSocket(`${WS_BASE}/ws?token=${token}`);
  sock.on("message", (raw) => events.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { sock.on("open", resolve); sock.on("error", reject); });
  await new Promise((r) => setTimeout(r, 250));
  return sock;
}
const adm15Events = [];
const admWs15 = await openSocket(admU.data.token, adm15Events);
const yelEvents = [];
const yelWs = await openSocket(yellerU.data.token, yelEvents);
const noEvents = [];
const noWs = await openSocket(nopermU.data.token, noEvents);
const admClientId = adm15Events[0]?.data?.client_id;
const yelClientId = yelEvents[0]?.data?.client_id;
admWs15.send(JSON.stringify({ type: "VOICE_JOIN", data: { server_id: srv14.data.id, channel_id: vch2.data.id } }));
yelWs.send(JSON.stringify({ type: "VOICE_JOIN", data: { server_id: srv14.data.id, channel_id: vch1.data.id } }));
noWs.send(JSON.stringify({ type: "VOICE_JOIN", data: { server_id: srv14.data.id, channel_id: vch1.data.id } }));
await new Promise((r) => setTimeout(r, 350));

admWs15.send(JSON.stringify({ type: "SIGNAL", data: { to_client_id: yelClientId, kind: "ice", payload: { candidate: "antes-de-yell" } } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  !yelEvents.some((e) => e.type === "SIGNAL" && e.data.payload?.candidate === "antes-de-yell"),
  "sin yell, la señalizacion entre canales no pasa",
);

yelWs.send(JSON.stringify({ type: "YELL_START", data: { server_id: srv14.data.id } }));
await new Promise((r) => setTimeout(r, 350));
assert(
  yelEvents.some((e) => e.type === "YELL_PEERS" && e.data.peers.some((p) => p.client_id === admClientId)),
  "al gritar recibe la lista de pares de todos los canales (incl. el otro canal)",
);
assert(
  adm15Events.some((e) => e.type === "YELL_STATE" && e.data.yelling === true),
  "el otro canal se entera de que esta gritando (YELL_STATE)",
);

yelWs.send(JSON.stringify({ type: "SIGNAL", data: { to_client_id: admClientId, kind: "ice", payload: { candidate: "grito" } } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  adm15Events.some((e) => e.type === "SIGNAL" && e.data.payload?.candidate === "grito"),
  "gritando, su señalizacion llega al otro canal",
);

noWs.send(JSON.stringify({ type: "YELL_START", data: { server_id: srv14.data.id } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  noEvents.some((e) => e.type === "YELL_ERROR"),
  "sin permiso, el servidor rechaza el yell (YELL_ERROR)",
);

yelWs.send(JSON.stringify({ type: "YELL_STOP", data: {} }));
await new Promise((r) => setTimeout(r, 300));
assert(
  adm15Events.some((e) => e.type === "YELL_STATE" && e.data.yelling === false),
  "al dejar de gritar, el otro canal lo ve apagado",
);
admWs15.close();
yelWs.close();
noWs.close();

console.log("16) Indicador de habla visible para todo el servidor (SPEAKING)");
const own16Events = [];
const ownWs16 = await openSocket(ownU.data.token, own16Events);
const usr16Events = [];
const usrWs16 = await openSocket(usrU.data.token, usr16Events);
const usr16ClientId = usr16Events[0]?.data?.client_id;
for (const sock of [ownWs16, usrWs16]) {
  sock.send(JSON.stringify({ type: "VOICE_JOIN", data: { server_id: srv14.data.id, channel_id: vch1.data.id } }));
}
await new Promise((r) => setTimeout(r, 350));

usrWs16.send(JSON.stringify({ type: "SPEAKING", data: { server_id: srv14.data.id, channel_id: vch1.data.id, speaking: true } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  own16Events.some((e) => e.type === "SPEAKING" && e.data.client_id === usr16ClientId && e.data.speaking === true),
  "el resto del servidor ve que el usuario esta hablando",
);
const speakingCount = own16Events.filter((e) => e.type === "SPEAKING" && e.data.speaking === true).length;
usrWs16.send(JSON.stringify({ type: "SPEAKING", data: { server_id: srv14.data.id, channel_id: vch2.data.id, speaking: true } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  own16Events.filter((e) => e.type === "SPEAKING" && e.data.speaking === true).length === speakingCount,
  "SPEAKING con canal incorrecto no se difunde",
);
usrWs16.send(JSON.stringify({ type: "SPEAKING", data: { server_id: srv14.data.id, channel_id: vch1.data.id, speaking: false } }));
await new Promise((r) => setTimeout(r, 300));
assert(
  own16Events.some((e) => e.type === "SPEAKING" && e.data.client_id === usr16ClientId && e.data.speaking === false),
  "al dejar de hablar se apaga para todos",
);
ownWs16.close();
usrWs16.close();

console.log("17) Amistades: solicitud, aceptacion en vivo y baja");
const faU = await api("POST", "/auth/register", { body: { username: `frienda_${suffix}`, email: `frienda_${suffix}@test.local`, password: "password123" } });
const fbU = await api("POST", "/auth/register", { body: { username: `friendb_${suffix}`, email: `friendb_${suffix}@test.local`, password: "password123" } });
const faEvents = [];
const faWs = await openSocket(faU.data.token, faEvents);
const fbEvents = [];
const fbWs = await openSocket(fbU.data.token, fbEvents);

const selfReq = await api("POST", `/users/${faU.data.user.id}/friend-request`, { token: faU.data.token, body: {} });
assert(selfReq.status === 400, "agregarse a uno mismo → 400");
const req1 = await api("POST", `/users/${fbU.data.user.id}/friend-request`, { token: faU.data.token, body: {} });
assert(req1.status === 201 && req1.data.status === "pending", "envia solicitud de amistad");
await new Promise((r) => setTimeout(r, 300));
assert(
  fbEvents.some((e) => e.type === "FRIEND_REQUEST" && e.data.user.id === faU.data.user.id),
  "el destinatario recibe FRIEND_REQUEST en vivo",
);
const dupReq = await api("POST", `/users/${fbU.data.user.id}/friend-request`, { token: faU.data.token, body: {} });
assert(dupReq.status === 409, "solicitud duplicada → 409");
const acceptBySender = await api("POST", `/users/${fbU.data.user.id}/friend-accept`, { token: faU.data.token, body: {} });
assert(acceptBySender.status === 404, "el emisor no puede aceptar su propia solicitud → 404");
const accept = await api("POST", `/users/${faU.data.user.id}/friend-accept`, { token: fbU.data.token, body: {} });
assert(accept.status === 200 && accept.data.status === "accepted", "el destinatario acepta");
await new Promise((r) => setTimeout(r, 300));
assert(
  faEvents.some((e) => e.type === "FRIEND_ACCEPTED" && e.data.user.id === fbU.data.user.id),
  "el emisor recibe FRIEND_ACCEPTED en vivo",
);
const listFa = await api("GET", "/users/me/friends", { token: faU.data.token });
assert(listFa.data.some((f) => f.user.id === fbU.data.user.id && f.status === "accepted"), "la amistad queda en la lista de ambos lados");
const removeFriend = await api("DELETE", `/users/${fbU.data.user.id}/friend`, { token: faU.data.token });
assert(removeFriend.status === 204, "eliminar la amistad → 204");
const listAfterRemove = await api("GET", "/users/me/friends", { token: faU.data.token });
assert(listAfterRemove.data.length === 0, "la lista queda vacia tras eliminar");
const noUserFriend = await api("POST", "/users/999999/friend-request", { token: faU.data.token, body: {} });
assert(noUserFriend.status === 404, "usuario inexistente → 404");
faWs.close();
fbWs.close();

console.log("18) Mensajes directos entre amigos");
const cxU = await api("POST", "/auth/register", { body: { username: `carol_${suffix}`, email: `carol_${suffix}@test.local`, password: "password123" } });
const dxU = await api("POST", "/auth/register", { body: { username: `dave_${suffix}`, email: `dave_${suffix}@test.local`, password: "password123" } });
const exU = await api("POST", "/auth/register", { body: { username: `erin_${suffix}`, email: `erin_${suffix}@test.local`, password: "password123" } });
await api("POST", `/users/${dxU.data.user.id}/friend-request`, { token: cxU.data.token, body: {} });
await api("POST", `/users/${cxU.data.user.id}/friend-accept`, { token: dxU.data.token, body: {} });
const dm1 = await api("POST", `/users/me/dm/${dxU.data.user.id}`, { token: cxU.data.token, body: { content: "hola por DM" } });
assert(dm1.status === 201 && dm1.data.content === "hola por DM", "carol le manda un DM a dave");
const dmListDave = await api("GET", `/users/me/dm/${cxU.data.user.id}`, { token: dxU.data.token });
assert(dmListDave.data.some((m) => m.id === dm1.data.id), "dave ve el DM en su conversación");
const dm2 = await api("POST", `/users/me/dm/${cxU.data.user.id}`, { token: dxU.data.token, body: { content: "respondiendo", reply_to_id: dm1.data.id } });
assert(dm2.status === 201 && dm2.data.reply?.content === "hola por DM", "respuesta en DM con cita al original");
const dmBlocked = await api("POST", `/users/me/dm/${exU.data.user.id}`, { token: cxU.data.token, body: { content: "¿quién sos?" } });
assert(dmBlocked.status === 403, "DM a un desconocido sin servidor en común → 403");
const dmEdit = await api("PATCH", `/users/me/dm/${dm2.data.id}`, { token: dxU.data.token, body: { content: "respondiendo (editado)" } });
assert(dmEdit.status === 200 && dmEdit.data.edited_at, "el autor edita su DM");
const dmDel = await api("DELETE", `/users/me/dm/${dm2.data.id}`, { token: dxU.data.token });
assert(dmDel.status === 204, "el autor borra su DM");

console.log("19) Roles a medida, canal privado, respuesta, fijado, mención, búsqueda y modo lento");
const cxServer = await api("POST", "/servers", { token: cxU.data.token, body: { name: "Server de Carol" } });
const cxServerId = cxServer.data.id;
const cxChannels = await api("GET", `/servers/${cxServerId}/channels`, { token: cxU.data.token });
const cxGeneral = cxChannels.data[0].id;
await api("POST", `/servers/${cxServerId}/members`, { token: cxU.data.token, body: { username: `dave_${suffix}` } });
const roleMod = await api("POST", `/servers/${cxServerId}/roles`, {
  token: cxU.data.token,
  body: { name: "Moderador", permissions: 1 | 2 | 4 | 16 | 32 },
});
assert(roleMod.status === 201 && roleMod.data.permissions === 55, "carol crea el rol Moderador (55)");
const assign = await api("PATCH", `/servers/${cxServerId}/members/${dxU.data.user.id}/role`, {
  token: cxU.data.token,
  body: { role_id: roleMod.data.id },
});
assert(assign.status === 200 && assign.data.permissions === 55, "dave queda como Moderador (permisos 55)");
const msgDave = await api("POST", `/channels/${cxGeneral}/messages`, {
  token: dxU.data.token,
  body: { content: `hola @carol_${suffix} reply test` },
});
assert(msgDave.status === 201 && msgDave.data.mentions.includes(cxU.data.user.id), "la mención a carol se detecta");
const msgCarol = await api("POST", `/channels/${cxGeneral}/messages`, {
  token: cxU.data.token,
  body: { content: "respuesta a dave", reply_to_id: msgDave.data.id },
});
assert(msgCarol.status === 201 && msgCarol.data.reply?.author_id === dxU.data.user.id, "respuesta con cita al autor");
const pinRes = await api("POST", `/messages/${msgCarol.data.id}/pin`, { token: dxU.data.token, body: { pinned: true } });
assert(pinRes.status === 200 && pinRes.data.pinned_at, "el moderador (no admin) puede fijar");
const pinnedList = await api("GET", `/channels/${cxGeneral}/pinned`, { token: cxU.data.token });
assert(pinnedList.data.some((m) => m.id === msgCarol.data.id), "el fijado aparece en la lista de fijados");
const searchRes = await api("GET", `/servers/${cxServerId}/search?q=reply%20test`, { token: cxU.data.token });
assert(searchRes.status === 200 && searchRes.data.some((m) => m.id === msgDave.data.id), "buscar en el servidor encuentra el mensaje");
const priv = await api("POST", `/servers/${cxServerId}/channels`, {
  token: cxU.data.token,
  body: { name: "secreto", type: "text", is_private: true, member_ids: [cxU.data.user.id] },
});
assert(priv.status === 201 && priv.data.is_private === true, "carol crea un canal privado");
const daveChannels = await api("GET", `/servers/${cxServerId}/channels`, { token: dxU.data.token });
assert(!daveChannels.data.some((c) => c.id === priv.data.id), "dave no ve el canal privado en su lista");
const davePrivPost = await api("POST", `/channels/${priv.data.id}/messages`, { token: dxU.data.token, body: { content: "¿hay alguien?" } });
assert(davePrivPost.status === 403, "dave no puede escribir en el canal privado");
const modMsg = await api("POST", `/channels/${cxGeneral}/messages`, { token: cxU.data.token, body: { content: "mensaje borrable por moderador" } });
const modDel = await api("DELETE", `/messages/${modMsg.data.id}`, { token: dxU.data.token });
assert(modDel.status === 204, "el moderador borra mensajes ajenos (MANAGE_MESSAGES)");
const fxU = await api("POST", "/auth/register", { body: { username: `frank_${suffix}`, email: `frank_${suffix}@test.local`, password: "password123" } });
await api("POST", `/servers/${cxServerId}/members`, { token: cxU.data.token, body: { username: `frank_${suffix}` } });
await api("PATCH", `/channels/${cxGeneral}`, { token: cxU.data.token, body: { slowmode_seconds: 30 } });
const slow1 = await api("POST", `/channels/${cxGeneral}/messages`, { token: fxU.data.token, body: { content: "primero" } });
assert(slow1.status === 201, "modo lento: el primer mensaje pasa");
const slow2 = await api("POST", `/channels/${cxGeneral}/messages`, { token: fxU.data.token, body: { content: "segundo" } });
assert(slow2.status === 429, "modo lento: el segundo seguido → 429");
await api("PATCH", `/channels/${cxGeneral}`, { token: cxU.data.token, body: { slowmode_seconds: 0 } });

console.log("20) Invites, bans y estados");
const inv1 = await api("POST", `/servers/${cxServerId}/invites`, { token: cxU.data.token, body: { max_uses: 1 } });
assert(inv1.status === 201 && inv1.data.code, "carol crea una invitación de 1 uso");
const invInfo = await api("GET", `/invites/${inv1.data.code}`, { token: exU.data.token });
assert(invInfo.status === 200 && invInfo.data.server.name === "Server de Carol", "la info del invite muestra el servidor");
const invJoin = await api("POST", `/invites/${inv1.data.code}/join`, { token: exU.data.token, body: {} });
assert(invJoin.status === 201 && invJoin.data.role === "member", "erin entra con el invite");
const invReuse = await api("POST", `/invites/${inv1.data.code}/join`, { token: exU.data.token, body: {} });
assert(invReuse.status === 410, "el invite de 1 uso se agota → 410");
const inv2 = await api("POST", `/servers/${cxServerId}/invites`, { token: cxU.data.token, body: {} });
const banDave = await api("POST", `/servers/${cxServerId}/members/${dxU.data.user.id}/ban`, { token: cxU.data.token, body: {} });
assert(banDave.status === 200, "carol banea a dave");
const daveAfterBan = await api("GET", `/servers/${cxServerId}/channels`, { token: dxU.data.token });
assert(daveAfterBan.status === 403, "el baneado ya no es miembro");
const bannedRejoin = await api("POST", `/invites/${inv2.data.code}/join`, { token: dxU.data.token, body: {} });
assert(bannedRejoin.status === 403, "el baneado no puede volver con invite → 403");
const unban = await api("DELETE", `/servers/${cxServerId}/members/${dxU.data.user.id}/ban`, { token: cxU.data.token });
assert(unban.status === 204, "carol le quita el baneo a dave");
const daveRejoin = await api("POST", `/invites/${inv2.data.code}/join`, { token: dxU.data.token, body: {} });
assert(daveRejoin.status === 201, "dave vuelve con invite tras el unban");
const statusRes = await api("PATCH", "/users/me/status", { token: cxU.data.token, body: { status: "dnd", status_text: "jugando" } });
assert(statusRes.status === 200 && statusRes.data.status === "dnd" && statusRes.data.status_text === "jugando", "carol pone su estado en dnd");
const membersList = await api("GET", `/servers/${cxServerId}/members`, { token: dxU.data.token });
assert(membersList.data.find((m) => m.id === cxU.data.user.id)?.status === "dnd", "los demás ven el estado de carol");
const userSearch = await api("GET", `/users/search?q=carol_${suffix}`, { token: dxU.data.token });
assert(userSearch.status === 200 && userSearch.data.some((u) => u.id === cxU.data.user.id), "buscar usuarios encuentra a carol");
const friendsPresence = await api("GET", "/users/me/friends", { token: cxU.data.token });
assert(friendsPresence.data.some((f) => f.user.id === dxU.data.user.id && "online" in f && "voice" in f), "la lista de amigos trae presencia y voz");

outWs.close();
anaWs.close();
ws.close();
console.log("\nSMOKE OK — la API funciona de punta a punta.");
