// Sala de voz en el hub: quién está (VOICE_ROSTER), micrófono propio
// (VOICE_SELF) y aviso de pantalla compartida, respetando canales privados.
// Usa una base temporal propia (no toca data/app.db).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "dslite-roster-"));
process.env.DATABASE_PATH = join(dir, "app.db");
process.env.DATABASE_JOURNAL = "delete";

const { db } = await import("../src/db.js");
const { RealtimeHub } = await import("../src/realtime.js");

after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const user = (name) =>
  Number(db.prepare("INSERT INTO users (username, password_hash, salt) VALUES (?, 'x', 'x')").run(name).lastInsertRowid);
const dueno = user("dueno");
const miembro = user("miembro");
const invitado = user("invitado");
const ajeno = user("ajeno");

const server = Number(db.prepare("INSERT INTO servers (name, owner_id) VALUES ('Gaming', ?)").run(dueno).lastInsertRowid);
const member = db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, ?)");
member.run(server, dueno, "owner");
member.run(server, miembro, "member");
member.run(server, invitado, "member");

const channel = (name, isPrivate) =>
  Number(
    db.prepare("INSERT INTO channels (server_id, name, type, is_private) VALUES (?, ?, 'voice', ?)")
      .run(server, name, isPrivate ? 1 : 0).lastInsertRowid,
  );
const publica = channel("Games", false);
const privada = channel("Secreta", true);
db.prepare("INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)").run(privada, invitado);

const hub = new RealtimeHub();
let nextId = 1;
function fakeClient(userId, voice, serverIds = [server]) {
  const sent = [];
  const client = {
    ws: { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) },
    userId,
    clientId: nextId++,
    serverIds: new Set(serverIds),
    voice,
    sent,
  };
  hub.clients.add(client);
  return client;
}
const pedir = (client, serverId = server) => {
  client.sent.length = 0;
  hub.handleClientMessage(client, JSON.stringify({ type: "VOICE_ROSTER", data: { server_id: serverId } }));
  return client.sent;
};

const enPublica = fakeClient(dueno, { serverId: server, channelId: publica });
const enPrivada = fakeClient(invitado, { serverId: server, channelId: privada });
const mirando = fakeClient(miembro, null);
const deAfuera = fakeClient(ajeno, null, []);

test("un miembro ve quién está en las salas públicas, no en las privadas ajenas", () => {
  const [msg] = pedir(mirando);
  assert.equal(msg.type, "VOICE_ROSTER");
  assert.equal(msg.data.server_id, server);
  assert.deepEqual(msg.data.users, [
    { user_id: dueno, client_id: enPublica.clientId, channel_id: publica, muted: false, deafened: false },
  ]);
});

test("VOICE_SELF: el micrófono apagado llega a quien ve la sala y queda en la foto", () => {
  for (const c of hub.clients) c.sent.length = 0;
  hub.handleClientMessage(enPublica, JSON.stringify({ type: "VOICE_SELF", data: { muted: true, deafened: false } }));
  const aviso = mirando.sent.find((m) => m.type === "VOICE_SELF");
  assert.deepEqual(aviso.data, {
    user_id: dueno, client_id: enPublica.clientId, server_id: server, channel_id: publica, muted: true, deafened: false,
  });
  assert.equal(deAfuera.sent.length, 0);
  assert.equal(pedir(mirando)[0].data.users[0].muted, true);
});

test("VOICE_SELF en una sala privada no le llega a quien no la ve", () => {
  for (const c of hub.clients) c.sent.length = 0;
  hub.handleClientMessage(enPrivada, JSON.stringify({ type: "VOICE_SELF", data: { muted: false, deafened: true } }));
  assert.equal(mirando.sent.length, 0);
  assert.equal(enPublica.sent.find((m) => m.type === "VOICE_SELF")?.data.deafened, true);
});

test("VOICE_SELF sin estar en voz se ignora", () => {
  for (const c of hub.clients) c.sent.length = 0;
  hub.handleClientMessage(mirando, JSON.stringify({ type: "VOICE_SELF", data: { muted: true } }));
  assert.ok([...hub.clients].every((c) => c.sent.length === 0));
});

test("el dueño y los invitados a la sala privada la ven", () => {
  const ids = (c) => pedir(c)[0].data.users.map((u) => u.client_id).sort();
  assert.deepEqual(ids(enPublica), [enPublica.clientId, enPrivada.clientId].sort());
  assert.deepEqual(ids(enPrivada), [enPublica.clientId, enPrivada.clientId].sort());
});

test("alguien que no es del servidor no recibe nada", () => {
  assert.deepEqual(pedir(deAfuera), []);
});

test("servidor sin nadie en voz: lista vacía", () => {
  enPublica.voice = null;
  enPrivada.voice = null;
  assert.deepEqual(pedir(mirando)[0].data.users, []);
});

test("el aviso de pantalla compartida (screen-avail) pasa entre dos de la misma sala", () => {
  const ana = fakeClient(miembro, { serverId: server, channelId: publica });
  const beto = fakeClient(dueno, { serverId: server, channelId: publica });
  hub.handleClientMessage(ana, JSON.stringify({
    type: "SIGNAL", data: { to_client_id: beto.clientId, kind: "screen-avail", payload: { available: true } },
  }));
  const [msg] = beto.sent;
  assert.equal(msg.type, "SIGNAL");
  assert.equal(msg.data.kind, "screen-avail");
  assert.equal(msg.data.from_client_id, ana.clientId);
  assert.deepEqual(msg.data.payload, { available: true });
  hub.clients.delete(ana);
  hub.clients.delete(beto);
});
