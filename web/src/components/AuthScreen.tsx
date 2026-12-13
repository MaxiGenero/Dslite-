import { useState, type FormEvent } from "react";
import { Alert, Button, Card, Input } from "@ds/components/index.ts";
import { ApiError, api, getServerUrl, setServerUrl, type AuthResponse, type User } from "../api";

interface AuthScreenProps {
  onAuth: (user: User, token: string) => void;
  theme: "dark" | "light" | "winamp";
  onToggleTheme: () => void;
}

function nextThemeIcon(theme: AuthScreenProps["theme"]): string {
  return theme === "dark" ? "☀️" : theme === "light" ? "🎛️" : "🌙";
}

export function AuthScreen({ onAuth, theme, onToggleTheme }: AuthScreenProps) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [serverUrl, setServerUrlState] = useState(() => getServerUrl());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    // La URL del servidor manda sobre el resto de las llamadas (API y WS).
    setServerUrl(serverUrl);
    setLoading(true);
    try {
      const res: AuthResponse =
        mode === "login"
          ? await api.login(username.trim(), password)
          : await api.register(username.trim(), password, displayName.trim());
      onAuth(res.user, res.token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Algo salió mal, probá de nuevo.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-screen">
      <button
        type="button"
        className="auth-theme-toggle"
        onClick={onToggleTheme}
        aria-label="Cambiar tema"
        title="Cambiar tema"
      >
        {nextThemeIcon(theme)}
      </button>

      <div className="auth-box">
        <div className="auth-brand">
          <span className="auth-logo" aria-hidden="true">💬</span>
          <h1>Discord-Lite</h1>
          <p>{mode === "login" ? "¡Qué bueno verte de nuevo!" : "Creá tu cuenta para empezar"}</p>
        </div>

        <Card padded>
          <div className="auth-mode-toggle" role="tablist" aria-label="Ingresar o registrarse">
            <Button
              type="button"
              variant={mode === "login" ? "primary" : "ghost"}
              role="tab"
              aria-selected={mode === "login"}
              onClick={() => { setMode("login"); setError(null); }}
            >
              Ingresar
            </Button>
            <Button
              type="button"
              variant={mode === "register" ? "primary" : "ghost"}
              role="tab"
              aria-selected={mode === "register"}
              onClick={() => { setMode("register"); setError(null); }}
            >
              Registrarme
            </Button>
          </div>

          {error && (
            <Alert tone="danger" title="No pudimos continuar" onDismiss={() => setError(null)}>
              {error}
            </Alert>
          )}

          <form className="auth-form" onSubmit={handleSubmit}>
            <Input
              label="Usuario"
              requiredMark
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              hint={mode === "register" ? "3-32 caracteres: letras, números, _ . -" : undefined}
            />
            {mode === "register" && (
              <Input
                label="Nombre para mostrar"
                autoComplete="name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Opcional, por defecto tu usuario"
              />
            )}
            <Input
              label="Contraseña"
              requiredMark
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              hint={mode === "register" ? "Mínimo 8 caracteres" : undefined}
            />
            <Input
              label="Servidor"
              type="text"
              inputMode="url"
              autoComplete="off"
              value={serverUrl}
              onChange={(e) => setServerUrlState(e.target.value)}
              placeholder="https://discord-lite-xxxx.onrender.com"
              hint="Opcional: vacío = el mismo servidor que sirvió esta página."
            />
            <Button type="submit" loading={loading} className="auth-submit">
              {mode === "login" ? "Ingresar" : "Crear cuenta"}
            </Button>
          </form>
        </Card>

        <p className="auth-footnote">
          ¿Primera vez? Registrate con cualquier usuario y contraseña (mín. 8).<br />
          La API tiene que estar corriendo en el puerto 3000.
        </p>
      </div>
    </div>
  );
}
