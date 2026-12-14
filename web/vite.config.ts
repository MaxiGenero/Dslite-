import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const webRoot = fileURLToPath(new URL(".", import.meta.url));
// Design System vendorizado en ./ds (ver ds/README.md): adentro del proyecto
// para que el build funcione igual en Docker que en local.
const dsSrc = fileURLToPath(new URL("./ds", import.meta.url));

// La API corre en el puerto 3000 (otro proceso: `npm start` en ../).
// El proxy deja todo bajo el mismo origen (5173): sin problemas de CORS
// y el WebSocket /ws también pasa por acá.
const apiProxy = {
  target: "http://127.0.0.1:3000",
  changeOrigin: true,
} as const;

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Componentes/tokens del Design System (carpeta ds/). Con find como string,
    // el resto de la ruta ("/tokens/...") se conserva tal cual.
    alias: [{ find: "@ds", replacement: dsSrc }],
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: 5173,
    fs: { allow: [webRoot, dsSrc] },
    proxy: {
      "/health": apiProxy,
      "/auth": apiProxy,
      "/users": apiProxy,
      "/servers": apiProxy,
      "/channels": apiProxy,
      "/messages": apiProxy,
      "/rtc": apiProxy,
      "/ws": { ...apiProxy, target: "ws://127.0.0.1:3000", ws: true },
    },
  },
});
