// Servidores ICE (STUN/TURN) para WebRTC: voz, llamadas y pantalla compartida.
//
// STUN alcanza cuando las dos redes permiten conexión directa. Cuando alguna
// no la permite (CGNAT, datos móviles, routers estrictos: muy común entre casas
// distintas), el audio solo llega si pasa por un servidor TURN que lo
// retransmite. Sin TURN el canal "conecta" (se ve quién está y quién habla)
// pero el otro no escucha nada.
//
// Variables de entorno (todas opcionales; ver "Voz entre redes distintas" en DEPLOY.md):
//
//   Opción A: Cloudflare TURN (credenciales temporales generadas acá)
//     CLOUDFLARE_TURN_KEY_ID     el "Turn Token ID" de la TURN key
//     CLOUDFLARE_TURN_API_TOKEN  el "API Token" de esa misma key
//
//   Opción B: cualquier TURN con usuario/contraseña fijos (Metered, coturn propio…)
//     TURN_URLS        lista separada por comas, ej.
//                      turn:turn.ejemplo.com:3478,turns:turn.ejemplo.com:443?transport=tcp
//     TURN_USERNAME    usuario del TURN
//     TURN_CREDENTIAL  contraseña del TURN
//
//   STUN_URLS          otros STUN, separados por comas (por defecto, los de Google)
import { authenticate } from "../auth.js";

const DEFAULT_STUN = ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"];
const CLOUDFLARE_TTL_S = 24 * 60 * 60;        // las credenciales duran 24 h…
const CLOUDFLARE_REFRESH_MS = 60 * 60 * 1000; // …y se renuevan 1 h antes de vencer

function list(value) {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** STUN + TURN fijo, solo con variables de entorno. */
export function iceServersFromEnv(env = process.env) {
  const stun = list(env.STUN_URLS);
  const servers = [{ urls: stun.length > 0 ? stun : DEFAULT_STUN }];
  const turn = list(env.TURN_URLS);
  if (turn.length > 0) {
    const entry = { urls: turn };
    if (env.TURN_USERNAME) entry.username = env.TURN_USERNAME;
    if (env.TURN_CREDENTIAL) entry.credential = env.TURN_CREDENTIAL;
    servers.push(entry);
  }
  return servers;
}

// Cloudflare también devuelve URLs en el puerto 53; los navegadores no las
// usan bien (cuelgan la búsqueda de caminos), así que se descartan.
function withoutPort53(servers) {
  return servers
    .map((s) => ({ ...s, urls: [].concat(s.urls ?? []).filter((u) => !/:53(\?|$)/.test(u)) }))
    .filter((s) => s.urls.length > 0);
}

/**
 * Arma el proveedor de servidores ICE. `fetchImpl` y `now` se inyectan para
 * probarlo sin red.
 */
export function createIceProvider({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  let cached = null; // { servers, expiresAt }
  let pending = null;

  async function cloudflare() {
    const res = await fetchImpl(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CLOUDFLARE_TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${env.CLOUDFLARE_TURN_API_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ ttl: CLOUDFLARE_TTL_S }),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) throw new Error(`Cloudflare TURN respondió ${res.status}`);
    const data = await res.json();
    const servers = withoutPort53([].concat(data.iceServers ?? []));
    if (servers.length === 0) throw new Error("Cloudflare TURN no devolvió servidores");
    return servers;
  }

  return async function getIceServers() {
    const base = iceServersFromEnv(env);
    if (!env.CLOUDFLARE_TURN_KEY_ID || !env.CLOUDFLARE_TURN_API_TOKEN) return base;

    if (cached && cached.expiresAt - CLOUDFLARE_REFRESH_MS > now()) return [...base, ...cached.servers];
    pending ??= cloudflare()
      .then((servers) => {
        cached = { servers, expiresAt: now() + CLOUDFLARE_TTL_S * 1000 };
        return servers;
      })
      .finally(() => { pending = null; });
    try {
      return [...base, ...(await pending)];
    } catch (err) {
      // Cloudflare caído o mal configurado: la voz sigue con lo que haya
      // (STUN y TURN fijo), y queda el aviso en la consola del servidor.
      console.error("[rtc] No se pudieron generar credenciales TURN de Cloudflare:", err.message);
      return cached ? [...base, ...cached.servers] : base;
    }
  };
}

export function rtcRoutes(app) {
  const getIceServers = createIceProvider();
  // Solo usuarios logueados: las credenciales del TURN no quedan públicas.
  app.get("/rtc/config", { preHandler: authenticate }, async () => ({
    ice_servers: await getIceServers(),
  }));
}
