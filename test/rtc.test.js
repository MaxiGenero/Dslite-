// Pruebas de la configuración STUN/TURN (sin red: fetch simulado).
// Correr con:  npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createIceProvider, iceServersFromEnv } from "../src/routes/rtc.js";

const urlsOf = (servers) => servers.flatMap((s) => [].concat(s.urls));

test("sin variables: solo STUN de Google", () => {
  const servers = iceServersFromEnv({});
  assert.equal(servers.length, 1);
  assert.ok(urlsOf(servers).every((u) => u.startsWith("stun:")));
});

test("TURN fijo por variables (Metered, coturn propio…)", () => {
  const servers = iceServersFromEnv({
    TURN_URLS: "turn:t.ejemplo.com:3478, turns:t.ejemplo.com:443?transport=tcp",
    TURN_USERNAME: "u",
    TURN_CREDENTIAL: "p",
  });
  assert.deepEqual(servers[1], {
    urls: ["turn:t.ejemplo.com:3478", "turns:t.ejemplo.com:443?transport=tcp"],
    username: "u",
    credential: "p",
  });
});

function fakeCloudflare({ fail = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (fail) return { ok: false, status: 401, json: async () => ({}) };
    return {
      ok: true,
      status: 201,
      json: async () => ({
        iceServers: [
          { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
          {
            urls: [
              "turn:turn.cloudflare.com:3478?transport=udp",
              "turn:turn.cloudflare.com:53?transport=udp",
              "turns:turn.cloudflare.com:443?transport=tcp",
            ],
            username: `user${calls.length}`,
            credential: "secret",
          },
        ],
      }),
    };
  };
  return { calls, fetchImpl };
}

const CF_ENV = { CLOUDFLARE_TURN_KEY_ID: "key123", CLOUDFLARE_TURN_API_TOKEN: "tok456" };

test("Cloudflare: pide credenciales con la key y el token, y descarta el puerto 53", async () => {
  const { calls, fetchImpl } = fakeCloudflare();
  const servers = await createIceProvider({ env: CF_ENV, fetchImpl })();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/turn\/keys\/key123\/credentials\/generate-ice-servers$/);
  assert.equal(calls[0].init.headers.authorization, "Bearer tok456");
  assert.equal(JSON.parse(calls[0].init.body).ttl, 86400);
  const urls = urlsOf(servers);
  assert.ok(urls.includes("turn:turn.cloudflare.com:3478?transport=udp"));
  assert.ok(urls.includes("turns:turn.cloudflare.com:443?transport=tcp"));
  assert.ok(!urls.some((u) => /:53(\?|$)/.test(u)), "no quedan URLs del puerto 53");
  assert.ok(urls.includes("stun:stun.l.google.com:19302"), "mantiene el STUN por defecto");
  assert.equal(servers.find((s) => s.username)?.credential, "secret");
});

test("Cloudflare: reutiliza las credenciales hasta 1 h antes de que venzan", async () => {
  const { calls, fetchImpl } = fakeCloudflare();
  let t = 0;
  const get = createIceProvider({ env: CF_ENV, fetchImpl, now: () => t });
  await get();
  t = 22 * 3600 * 1000; // 22 h después: todavía sirven
  await get();
  assert.equal(calls.length, 1);
  t = 23.5 * 3600 * 1000; // a menos de 1 h de vencer: se renuevan
  const servers = await get();
  assert.equal(calls.length, 2);
  assert.equal(servers.find((s) => s.username)?.username, "user2");
});

test("Cloudflare: varios pedidos a la vez generan una sola credencial", async () => {
  const { calls, fetchImpl } = fakeCloudflare();
  const get = createIceProvider({ env: CF_ENV, fetchImpl });
  await Promise.all([get(), get(), get()]);
  assert.equal(calls.length, 1);
});

test("Cloudflare caído o token inválido: la voz sigue con STUN (no rompe)", async () => {
  const { fetchImpl } = fakeCloudflare({ fail: true });
  const originalError = console.error;
  console.error = () => {};
  try {
    const servers = await createIceProvider({ env: CF_ENV, fetchImpl })();
    assert.deepEqual(servers, iceServersFromEnv({}));
  } finally {
    console.error = originalError;
  }
});
