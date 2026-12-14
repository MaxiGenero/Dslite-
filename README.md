# DSlite API

API estilo Discord (usuarios, servidores, canales, mensajes + tiempo real por
WebSocket) pensada para consumir **lo mínimo**: un solo proceso Node,
Fastify, y SQLite en un solo archivo con `node:sqlite` (integrado en Node,
cero dependencias nativas). Sin Docker, sin PostgreSQL, sin Redis.

## Cómo correrla

```bash
cd discord-lite
npm install
npm start            # http://127.0.0.1:3000  ·  WS: ws://127.0.0.1:3000/ws?token=...
```

En otra terminal, la prueba completa punta a punta:

```bash
npm run smoke
```

## Frontend (`web/`)

App en React + TypeScript que usa el Design System local, vendorizado en
`web/ds/` (copia de `../design-system/src`, ver `web/ds/README.md`) para que
el proyecto sea desplegable por sí solo. Vite proxea la API
al puerto 3000, así que el front y el WebSocket (`/ws`) van por el mismo
origen (5173) sin CORS:

```bash
# terminal 1: API                terminal 2: front
npm start                        npm run web        # o: cd web && npm install && npm run dev
# http://127.0.0.1:3000          # http://127.0.0.1:5173
```

Con ambas corriendo, la prueba del front completo (incluye WS por el proxy):

```bash
npm run smoke:web
```

Incluye login/registro, servidores y canales (crear, editar, borrar),
miembros (invitar/expulsar/abandonar), renombrar servidor y canal, editar
tema y tu nombre para mostrar, chat en tiempo real por WebSocket con
mensajes agrupados por autor, separadores por día, badges de no leídos e
indicador «escribiendo…», canales de voz WebRTC con mute/ensordecer e
indicador de quién habla, y temas claro, oscuro y **Winamp** (aspecto
clásico Winamp 2.x; se elige con el botón de tema y queda guardado).
El token queda en `localStorage` (`dslite.token` / `dslite.user`);
la URL del servidor API en `dslite.serverUrl` (vacío = mismo origen;
en el build de escritorio se preselecciona con `VITE_API_URL`).

**Un solo puerto (producción):** con `npm run build` en `web/`, la propia API
sirve el front compilado desde `web/dist` (mismo origen, puerto 3000; ruta
configurable con `WEB_DIST`). Así un único proceso alcanza para desplegar en
cualquier hosting de Node — o exponerlo con un túnel, ej.:
`cloudflared tunnel --url http://127.0.0.1:3000`. En ese caso los cambios en
`web/src` recién se ven tras recompilar; para editar con recarga en caliente
seguí usando el dev server del puerto 5173.

Variables de entorno: `PORT` (3000), `HOST` (127.0.0.1; usá `0.0.0.0` para
exponerla en tu red local), `DATABASE_PATH` (`data/app.db`),
`JWT_SECRET` (obligatorio cambiarlo fuera de tu máquina).

## Arquitectura (en orden de aprendizaje)

```
src/
  server.js       entrypoint: escucha en PORT/HOST
  app.js          arma Fastify, CORS, manejo de errores uniforme
  db.js           esquema SQLite (users/servers/members/channels/messages)
  auth.js         scrypt para contraseñas + JWT HS256 hecho a mano + preHandler
  realtime.js     hub WebSocket: cada socket se suscribe a los servidores del usuario
  presenters.js   forma pública de entidades (nunca expone password_hash/salt)
  validate.js     validación simple con errores 400 claros
  routes/
    auth.js       registro, login, /users/me
    servers.js    CRUD de servidores + miembros (roles owner/admin/member)
    channels.js   CRUD de canales (text/voice; la voz en vivo va por WebRTC, ver abajo)
    messages.js   historial con cursor (?before=), crear/editar/borrar + broadcast
```

**Por qué es liviana:** logger apagado, `bodyLimit` de 16 KB, DB sincrónica
embebida (sin red ni proceso extra), y las suscripciones WebSocket en memoria
del mismo proceso. El “broadcast” busca en memoria los sockets de los
miembros del servidor — para una escala casera/pequeña sobra; si algún día
necesitás escalar a varias instancias recién ahí conviene Redis.

## Endpoints

Todos salvo `/health` y `/auth/*` requieren `Authorization: Bearer <token>`.

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/auth/register` | `{username, password, display_name?}` → `{user, token}` |
| POST | `/auth/login` | `{username, password}` → `{user, token}` |
| GET | `/users/me` | usuario actual |
| PATCH | `/users/me` | `{display_name}` |
| POST | `/servers` | `{name}` — crea servidor (owner) + canal `#general` |
| GET | `/servers` | mis servidores (con mi rol en cada uno) |
| GET | `/servers/:id` | detalle (miembros) |
| PATCH | `/servers/:id` | renombrar (owner/admin) |
| DELETE | `/servers/:id` | borrar (solo owner) |
| GET | `/servers/:id/members` | miembros con rol |
| POST | `/servers/:id/members` | invitar por `{username}` o `{user_id}` (owner/admin) |
| DELETE | `/servers/:id/members/:userId` | expulsar o salir |
| GET | `/servers/:id/channels` | canales del servidor |
| POST | `/servers/:id/channels` | `{name, type?: text\|voice, topic?}` (owner/admin) |
| GET | `/channels/:id` | detalle del canal |
| PATCH | `/channels/:id` | `{name?, topic?}` (owner/admin) |
| DELETE | `/channels/:id` | borrar (owner/admin) |
| GET | `/channels/:id/messages?limit=50&before=` | historial (cursor por id) |
| POST | `/channels/:id/messages` | `{content}` (máx. 2000) → broadcast `MESSAGE_CREATE` |
| PATCH | `/messages/:id` | editar (solo autor) |
| DELETE | `/messages/:id` | borrar (autor, owner o admin) |
| GET | `/rtc/config` | servidores STUN/TURN para WebRTC (`{ice_servers}`; TURN por env, ver `DEPLOY.md`) |

Errores: siempre `{ "error": "..." }` con status 400/401/403/404/409.

## Tiempo real (WebSocket)

```
GET /ws?token=<JWT>
```

Al conectar llega `{type:"READY", data:{user_id, client_id}}` (cada pestaña
tiene su `client_id`). Eventos entrantes (estilo gateway de Discord):
`MESSAGE_CREATE`, `MESSAGE_UPDATE`, `MESSAGE_DELETE`, `CHANNEL_CREATE`,
`CHANNEL_UPDATE`, `CHANNEL_DELETE`, `SERVER_UPDATE`, `SERVER_MEMBER_ADD`,
`SERVER_MEMBER_REMOVE`. Solo reciben el evento los miembros conectados de ese
servidor. Ej.: `MESSAGE_CREATE` data = el mensaje completo, con `author`.

**Voz (WebRTC peer-to-peer):** el audio va directo entre navegadores; el hub
solo señaliza y mantiene la presencia. El cliente manda
`VOICE_JOIN {server_id, channel_id}` / `VOICE_LEAVE` y
`SIGNAL {to_client_id, kind: offer|answer|ice, payload}`. El servidor valida
membresía y que ambos estén en el mismo canal de voz, responde al que entra
con `VOICE_PEERS` (los `client_id` ya conectados) y anuncia `VOICE_STATE`
(entradas/salidas, también al desconectar) a los miembros del servidor. El
front (`web/`) pone micrófono con `getUserMedia`, una `RTCPeerConnection`
por par (quien entra inicia), mute y salida limpia al cambiar de servidor,
borrar el canal o cerrar sesión. Alcanza para grupos chicos; escalar a
muchos usuarios requeriría un SFU.

Cada par usa *perfect negotiation*: cualquiera de los dos puede renegociar
en cualquier momento (empezar o dejar de compartir pantalla con la llamada
ya conectada) y si las dos ofertas se cruzan, el lado "educado" (el de
`client_id` menor) cede. Si la conexión falla se reintenta una vez con
reinicio de ICE. Los servidores STUN/TURN salen de `GET /rtc/config`: **entre
redes distintas hace falta un TURN** o el otro no escucha (ver `DEPLOY.md`).

**Invitaciones y llamadas directas:** `VOICE_INVITE {to_user_id, server_id,
channel_id}` le llega como notificación a las sesiones abiertas del invitado
(solo si es miembro del servidor) con botón para unirse al canal. La llamada
1:1 usa `DM_CALL {to_user_id, call_id}`, `DM_SIGNAL {to_user_id, call_id,
kind, payload}` y `DM_HANGUP {to_user_id, call_id, reason}` (declined/busy/
no-answer/ended): el hub los reenvía a las sesiones del otro usuario y el
front negocia WebRTC por `call_id`, con panel de llamada (aceptar/rechazar,
mute, ensordecer, colgar) y timeout de timbre de 30 s. Las notificaciones
del front son toasts con acción (abrir servidor, unirse a voz) y auto-cierre.

## Ejemplo rápido con curl

```bash
TOKEN=$(curl -s -X POST localhost:3000/auth/register -H 'content-type: application/json' \
  -d '{"username":"ana","password":"password123"}' | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).token))")

curl -X POST localhost:3000/servers -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"name":"Mi Comunidad"}'
```

## Próximos pasos sugeridos (cuando quieras seguir)

1. ~~**Frontend mínimo** usando el Design System de `../design-system`~~ — **hecho** (`web/`, ver arriba).
2. Roles finos (permisos por canal), reacciones, respuestas/hilos, typing indicators.
3. Adjuntos (con límite y async), búsqueda de mensajes, rate limiting.
4. Voz de verdad (WebRTC SFU) — es la parte pesada; por eso quedó fuera del MVP.
5. Tests automáticos con `node --test` (hoy hay `scripts/smoke.mjs` end-to-end).
