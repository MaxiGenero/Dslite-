# Desplegar DSlite (permanente, URL propia)

Todo corre en **un solo proceso**: la API en `$PORT` sirve además el front
compilado (`web/dist` lo genera el `Dockerfile`). No hay que configurar nada
del front en el hosting: mismo origen, WebSocket incluido.

## Opción principal — Fly.io (producción actual, persistente)

Es el servidor que está en vivo hoy (`https://dslite.fly.dev`): máquina
`shared-cpu-1x` 256 MB siempre encendida + volumen de 3 GB con la SQLite
(`DATABASE_PATH=/app/data/app.db`), HTTPS automático y WebSocket. Costo
esperado ~US$2,7/mes, cubierto por el crédito mensual del plan Free al
cargar una tarjeta de verificación. La config vive en `fly.toml`:

```bash
fly apps create dslite
fly volumes create dslite_data --size 3 --region iad -a dslite --yes
fly secrets set JWT_SECRET=$(openssl rand -hex 32) \
  APP_PUBLIC_URL=https://dslite.fly.dev -a dslite
fly deploy            # desde la raíz del repo; GitHub Actions no despliega a Fly
```

Datos seguros: al agregar tarjeta desaparece el límite de paradas a los
5 minutos del crédito inicial sin tarjeta. Actualizar = `fly deploy` tras
cada cambio (Fly no escucha pushes de GitHub: el deploy es manual/CI).

## Opción A — Render (gratis, sin tarjeta)

1. Subí este proyecto a un repo de GitHub (incluido `Dockerfile` y `render.yaml`).
2. En [render.com](https://render.com): **New → Blueprint**, conectá el repo.
   Render lee `render.yaml`, construye la imagen y te da una URL
   `https://dslite-xxxx.onrender.com`.

Limitación del plan free: la instancia se duerme tras ~15 min sin uso
(la primera visita tarda ~1 min en despertar) y el disco es efímero: los
datos de SQLite se pierden en cada redeploy/reinicio.

## Opción B — Google Cloud Run (desde Cloud Shell)

Con un proyecto de GCP con billing habilitado:

```bash
gcloud config set project TU_PROYECTO
cd ~/discord-lite
gcloud run deploy dslite --source . --region southamerica-east1 \
  --allow-unauthenticated --set-env-vars HOST=0.0.0.0,JWT_SECRET=$(openssl rand -hex 32)
```

Cloud Run inyecta `PORT` (8080) y la app lo respeta; la URL queda
`https://dslite-xxxxx.run.app`. Ojo: SQLite vive en el filesystem
efímero de cada instancia (con `--min-instances=1` y poco tráfico alcanza
para demo; para producción real haría falta una base externa).

## Opción C — Cualquier servidor con Docker

```bash
docker build -t dslite .
docker run -d --name dslite -p 3000:3000 \
  -e JWT_SECRET=$(openssl rand -hex 32) dslite
# http://TU_SERVIDOR:3000
```

## Opción D — VM propia permanente y gratis (Oracle Always Free) ⭐ persistencia real

La única vía **gratis y persistente**: tu base SQLite vive en el disco de la
VM y sobrevive reinicios y redeploys (en Render free se borra). Oracle Cloud
tiene un nivel Always Free (sin vencimiento): cuenta en
<https://www.oracle.com/cloud/free/> (pide verificación de identidad/tarjeta,
sin cargo) → crear una VM **Always Free** (shape Ampere A1 Flex, 2 OCPU /
12 GB, o la micro AMD) con Ubuntu y tu clave SSH pública.

1. En la red de la VM (VCN → Security List), agregá una regla de ingreso
   **TCP 80** desde `0.0.0.0/0`.
2. Conectate por SSH (`ssh ubuntu@TU_IP_PUBLICO`; en Windows, PowerShell trae
   OpenSSH) — o usá la terminal de Oracle Cloud Shell.
3. Instalá con un comando:

```bash
git clone https://github.com/MaxiGenero/Dslite-.git && cd Dslite- && bash install.sh
```

`install.sh` instala Docker si falta, genera el `.env` con un `JWT_SECRET`
propio, construye la imagen y levanta `docker-compose.yml` (puerto host 80 →
3000, volumen `./data` persistente). Tu URL permanente queda
`http://LA_IP_DE_LA_VM`.

- **Actualizar:** `git pull && sudo docker compose up -d --build` (los datos
  en `./data` no se tocan).
- **Backup:** copiá `data/app.db` (con el servicio parado o con `sqlite3
  .backup`) a otro lado; restaurarlo es volver a dejar ese archivo en `./data`.
- Recién con esto tienen sentido cuentas, servidores y configuraciones
  permanentes: cada usuario que ingresa encuentra sus servidores tal cual
  los dejó la última vez.

## Email para restablecer contraseñas (SMTP)

El registro pide email único y el reset se hace con un **link al mail**
(token de un uso, 1 hora). Sin SMTP configurado, el link queda en el outbox
del servidor (`data/dev-outbox/`) y **no le llega a nadie**: hay que cargar
un SMTP real como variables del servicio (en Fly: `fly secrets set ...`).

Opción simple y gratuita — **Gmail con contraseña de aplicación**:
1. En tu cuenta de Google activá la verificación en 2 pasos y creá una
   *contraseña de aplicación* para correo (myaccount.google.com → Seguridad).
2. Cargá en el servidor (Render/Fly/VM):
   ```
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=tu@gmail.com
   SMTP_PASS=<contraseña de aplicación>
   MAIL_FROM=DSlite <tu@gmail.com>
   APP_PUBLIC_URL=https://tu-url-publica
   ```
Alternativas: Resend (`smtp.resend.com:465`, usuario `resend`, contraseña =
API key; para enviar a otros hace falta verificar un dominio) o Brevo
(`smtp-relay.brevo.com:587`). Límite del modo sin configurar: los links
solo quedan en el outbox local del servidor.

## Variables de entorno

| Variable | Default | Nota |
|---|---|---|
| `PORT` | `3000` | La mayoría de los hosts lo inyectan (Render, Cloud Run…). |
| `HOST` | `127.0.0.1` en local / `0.0.0.0` en la imagen | En hosting tiene que ser `0.0.0.0`. |
| `DATABASE_PATH` | `data/app.db` | Montá un volumen ahí si querés persistencia. |
| `JWT_SECRET` | secreto de desarrollo | **Cambiar siempre en producción.** |
| `WEB_DIST` | `web/dist` | Dónde está el front compilado. |
| `APP_PUBLIC_URL` | (origen del request) | URL pública para el link de reset que va por mail. |
| `SMTP_HOST/PORT/USER/PASS`, `MAIL_FROM` | — | SMTP para enviar el link de reset (sección anterior). |
| `CLOUDFLARE_TURN_KEY_ID` | — | TURN de Cloudflare (opción A, abajo). **Sin un TURN la voz falla entre muchas redes.** |
| `CLOUDFLARE_TURN_API_TOKEN` | — | Token de esa misma TURN key. |
| `TURN_URLS` | — | TURN con usuario fijo (opción B), separados por coma. |
| `TURN_USERNAME` | — | Usuario del TURN (opción B). |
| `TURN_CREDENTIAL` | — | Contraseña del TURN (opción B). |
| `STUN_URLS` | STUN de Google | Solo si querés usar otros STUN. |

## Voz entre redes distintas: servidor TURN

La voz, las llamadas y la pantalla compartida van **directo entre los
navegadores** (WebRTC). El servidor de DSlite solo los presenta. Con STUN
(incluido) eso anda cuando las dos redes permiten la conexión directa, pero
muchas no lo permiten (CGNAT del proveedor, datos móviles, routers estrictos).
El síntoma es justo ese: los dos aparecen en el canal, se ve quién habla,
pero **el otro no escucha nada** ni ve la pantalla.

La solución es un servidor **TURN**, que retransmite el audio/video cuando
no hay camino directo. Solo se usa cuando hace falta; si hay conexión
directa, el tráfico no pasa por él.

**Opción A (recomendada): Cloudflare TURN.** Plan gratis amplio (al
momento de escribir esto, los primeros 1.000 GB al mes). El servidor de
DSlite genera solo las credenciales temporales; vos cargás dos valores:

1. En <https://dash.cloudflare.com> (cuenta gratis) → **Realtime** →
   **TURN Server** → **Create** (nombre: `dslite`).
2. Copiá los dos valores que muestra: **Turn Token ID** y **API Token**
   (el token se ve una sola vez; si lo perdés, creá otra key).
3. En el hosting, como variables de entorno:

```bash
CLOUDFLARE_TURN_KEY_ID=<Turn Token ID>
CLOUDFLARE_TURN_API_TOKEN=<API Token>
```

**Opción B: TURN con usuario y contraseña fijos** (Metered, otro servicio,
o `coturn` propio en la VM de la opción D abriendo UDP 3478 y el rango de
relay). Copiá las URLs, el usuario y la contraseña que te da el servicio:

```bash
TURN_URLS=turn:turn.ejemplo.com:3478,turn:turn.ejemplo.com:443?transport=tcp,turns:turn.ejemplo.com:443?transport=tcp
TURN_USERNAME=usuario
TURN_CREDENTIAL=contraseña
```

Incluí las variantes `?transport=tcp` y `turns:` en el 443 si el servicio
las ofrece: atraviesan firewalls que bloquean UDP.

**En Fly (producción):**
`fly secrets set CLOUDFLARE_TURN_KEY_ID=... CLOUDFLARE_TURN_API_TOKEN=... -a dslite`
(o dashboard → Secrets). **En Render:** servicio → **Environment** → agregar
las variables (el `render.yaml` ya las declara). Ojo: en el plan free de
Render **cada deploy borra la base** (usuarios, servidores, mensajes); si
no querés perderla ahora, guardá sin redeployar y se aplican en el próximo
deploy.

La app las toma de `GET /rtc/config` (solo usuarios logueados) al entrar a
un canal de voz o a una llamada. En el canal, al lado de cada persona se ve
**conectando…** o **sin conexión** si el enlace con ella no se logra. Si
Cloudflare falla, el servidor lo avisa en sus logs y la voz sigue con STUN.

**App de escritorio:** trae el front adentro, así que las mejoras de voz le
llegan recién con un instalador nuevo (bump de versión + tag, ver
`DESKTOP.md`). Las variables de TURN, en cambio, no requieren recompilar.

Sin Docker también vale el proceso pelado: `cd web && npm run build` +
`npm start` en la raíz (con `HOST=0.0.0.0`).
