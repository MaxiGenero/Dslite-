# Desplegar Discord-Lite (permanente, URL propia)

Todo corre en **un solo proceso**: la API en `$PORT` sirve además el front
compilado (`web/dist` lo genera el `Dockerfile`). No hay que configurar nada
del front en el hosting: mismo origen, WebSocket incluido.

## Opción A — Render (gratis, sin tarjeta)

1. Subí este proyecto a un repo de GitHub (incluido `Dockerfile` y `render.yaml`).
2. En [render.com](https://render.com): **New → Blueprint**, conectá el repo.
   Render lee `render.yaml`, construye la imagen y te da una URL
   `https://discord-lite-xxxx.onrender.com`.

Limitación del plan free: la instancia se duerme tras ~15 min sin uso
(la primera visita tarda ~1 min en despertar) y el disco es efímero: los
datos de SQLite se pierden en cada redeploy/reinicio.

## Opción B — Google Cloud Run (desde Cloud Shell)

Con un proyecto de GCP con billing habilitado:

```bash
gcloud config set project TU_PROYECTO
cd ~/discord-lite
gcloud run deploy discord-lite --source . --region southamerica-east1 \
  --allow-unauthenticated --set-env-vars HOST=0.0.0.0,JWT_SECRET=$(openssl rand -hex 32)
```

Cloud Run inyecta `PORT` (8080) y la app lo respeta; la URL queda
`https://discord-lite-xxxxx.run.app`. Ojo: SQLite vive en el filesystem
efímero de cada instancia (con `--min-instances=1` y poco tráfico alcanza
para demo; para producción real haría falta una base externa).

## Opción C — Cualquier servidor con Docker

```bash
docker build -t discord-lite .
docker run -d --name discord-lite -p 3000:3000 \
  -e JWT_SECRET=$(openssl rand -hex 32) discord-lite
# http://TU_SERVIDOR:3000
```

## Variables de entorno

| Variable | Default | Nota |
|---|---|---|
| `PORT` | `3000` | La mayoría de los hosts lo inyectan (Render, Cloud Run…). |
| `HOST` | `127.0.0.1` en local / `0.0.0.0` en la imagen | En hosting tiene que ser `0.0.0.0`. |
| `DATABASE_PATH` | `data/app.db` | Montá un volumen ahí si querés persistencia. |
| `JWT_SECRET` | secreto de desarrollo | **Cambiar siempre en producción.** |
| `WEB_DIST` | `web/dist` | Dónde está el front compilado. |

Sin Docker también vale el proceso pelado: `cd web && npm run build` +
`npm start` en la raíz (con `HOST=0.0.0.0`).
