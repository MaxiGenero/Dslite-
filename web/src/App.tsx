import { useCallback, useEffect, useState } from "react";
import { AuthScreen } from "./components/AuthScreen";
import { ChatApp } from "./components/ChatApp";
import { ApiError, api, clearSession, getSavedUser, getToken, saveSession, type User } from "./api";

const THEME_KEY = "discord-lite.theme";

function initialTheme(): "dark" | "light" {
  return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
}

export default function App() {
  const [theme, setTheme] = useState<"dark" | "light">(initialTheme);
  const [user, setUser] = useState<User | null>(() => (getToken() ? getSavedUser() : null));

  // Tema oscuro: solo cambia [data-theme] en <html>; los tokens se redefinen solos.
  useEffect(() => {
    if (theme === "dark") document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  // Si hay token guardado, lo valido contra el servidor (puede haber expirado el JWT).
  useEffect(() => {
    const token = getToken();
    if (!token) return;
    api.me()
      .then((fresh) => {
        setUser(fresh);
        saveSession(token, fresh);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          clearSession();
          setUser(null);
        }
        // Si la API no responde, dejamos la sesión cacheada: la pantalla de chat avisará.
      });
  }, []);

  // Actualizaciones automáticas: solo dentro de la app de escritorio (Tauri).
  // Al abrir, consulta el feed de releases; si hay versión nueva, pregunta,
  // descarga, instala y reinicia. En el navegador esto ni se ejecuta.
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    (async () => {
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        const update = await check();
        if (cancelled || !update) return;
        const ok = window.confirm(
          `Hay una nueva versión de Discord-Lite (v${update.version}). ¿Actualizamos ahora?`,
        );
        if (!ok) return;
        await update.downloadAndInstall();
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      } catch {
        // Sin endpoint de updates configurado (dev) o sin conexión: silencio.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleAuth = useCallback((u: User, token: string) => {
    saveSession(token, u);
    setUser(u);
  }, []);

  const handleLogout = useCallback(() => {
    clearSession();
    setUser(null);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  }, []);

  if (!user) {
    return <AuthScreen onAuth={handleAuth} theme={theme} onToggleTheme={toggleTheme} />;
  }
  return <ChatApp user={user} theme={theme} onToggleTheme={toggleTheme} onLogout={handleLogout} />;
}
