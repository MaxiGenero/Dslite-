# Discord-Lite para Windows (Tauri) — instalador + auto-update

La app de escritorio es un **cliente liviano**: carga el front compilado y
habla con tu servidor público (no lleva API ni base adentro). Un solo
instalador `.exe` (NSIS) o `.msi`, y al abrir consulta GitHub Releases: si
hay versión nueva, pregunta, descarga, instala y se reinicia sola.

```
[acá editás] → bump de versión + tag vX.Y.Z → GitHub Actions (Windows)
  → Release con Discord-Lite_x.y.z_x64-setup.exe + latest.json
  → las apps instaladas se actualizan al abrir
```

El front/API en tu servidor se actualizan aparte al desplegar el server
(`DEPLOY.md`); el instalador solo cambia cuando toca la cáscara (esto).

## Puesta en marcha (una sola vez)

### 1. Servidor público con URL fija
Desplegá según `DEPLOY.md` (Render/Cloud Run) y anotá la URL, ej.
`https://discord-lite-xxxx.onrender.com`. Esa es la dirección a la que se
conectan todos los instalados (y podés cambiarla en la pantalla de acceso:
campo **Servidor**).

### 2. Repo en GitHub
Este proyecto todavía no es git. Creá un repo (público: el feed de updates
tiene que ser legible sin login), subí esta carpeta completa:

```bash
cd ~/discord-lite
git init && git add . && git commit -m "Discord-Lite completo (API + front + escritorio)"
git remote add origin https://github.com/TU_USUARIO/TU_REPO.git
git push -u origin main
```

### 3. Clave de firma de actualizaciones (gratis, minisign)
El updater verifica que cada update lo haya firmado **vos**. Generá la
clave **una** vez y guardala como secreto — si la perdés, los usuarios
actuales van a necesitar reinstalar a mano una vez:

```bash
npm --prefix desktop run tauri signer generate -p "" -w ~/.tauri/discord-lite.key
```

- Imprime la **clave pública**: pegala en
  `desktop/src-tauri/tauri.conf.json` → `plugins.updater.pubkey`
  (reemplaza `REPLACE_WITH_TAURI_UPDATER_PUBLIC_KEY`). Es pública, va al repo.
- El archivo `~/.tauri/discord-lite.key` es la **privada** (si pusiste
  contraseña, anotarla). **Nunca** al repo (ya está en `.gitignore`).
- En el endpoint de updates del mismo `tauri.conf.json`, reemplazá
  `REPLACE_OWNER/REPLACE_REPO` por tu usuario/repo de GitHub.

### 4. Secrets y variables en GitHub (Settings → Secrets and variables → Actions)
| Tipo | Nombre | Valor |
|---|---|---|
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | Contenido del archivo `.key` |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | La contraseña si pusiste una (si no, dejala vacía) |
| Variable | `DISCORD_LITE_SERVER_URL` | URL pública de tu servidor (paso 1) |

### 5. Primer release
Subí la versión en los tres lugares (deben coincidir):
`desktop/src-tauri/tauri.conf.json`, `desktop/package.json` y
`desktop/src-tauri/Cargo.toml`. Después:

```bash
git add . && git commit -m "v0.1.0"
git tag v0.1.0 && git push origin main v0.1.0
```

GitHub Actions (`.github/workflows/release-desktop.yml`, runner Windows)
compila todo y crea el Release `v0.1.0` con el instalador. Compartís el
`.exe` — al abrirla, la app ya sabe actualizarse sola.

## Parchear desde acá (el circuito normal)

1. Editás el código (front en `web/src`, cáscara en `desktop/`).
2. Bump de versión en los tres archivos del paso 5 + commit.
3. `git tag v0.1.1 && git push origin v0.1.1`.
4. Actions publica; quienes tengan la app abierta/la abran ven el cartel
   de actualización. Nada más.

## Desarrollo local en Windows

Requisitos: Node 24, Rust stable (rustup) y las *Build Tools de Visual
Studio* (carga “Desktop development with C++”) — requisitos estándar de
Tauri. Después:

```bash
npm ci --prefix web
npm ci --prefix desktop
# API local para el dev server del front (el proxy de Vite apunta a :3000):
npm start                                    # terminal 1
npm --prefix desktop run dev                 # terminal 2: ventana de la app
```

`tauri dev` levanta el front con recarga en caliente apuntando a tu API
local. Para probar contra el servidor público, cerrá la app y abrí la web
compilada con `VITE_API_URL=https://tu-servidor npm --prefix web run build`,
o cargá la URL en el campo **Servidor** de la pantalla de acceso.

## Notas y límites honestos

- **Sin firma de código comercial** (certificado OV/EV o Azure Trusted
  Signing), Windows muestra SmartScreen (“editor desconocido”) al instalar
  la primera vez: *Más información → Ejecutar de todas formas*. Para
  compartir ampliamente conviene firmar (costo anual); el **updater**
  igual funciona porque verifica con la clave minisign de arriba.
- El servidor tiene que estar **online** para que la app conecte (si no,
  el login avisa que no se pudo conectar y podés apuntar el campo
  Servidor a otro lado).
- La app instalada no guarda datos propios: todo vive en tu servidor
  (SQLite de `DEPLOY.md`, con su limitación de disco efímero en planes
  gratis).
- macOS/Linux quedan para después: sumar sus runners al workflow y
  notaría macOS si lo necesitás.
