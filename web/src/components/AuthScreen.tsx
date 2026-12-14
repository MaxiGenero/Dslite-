import { useState, type FormEvent } from "react";
import { Alert, Button, Card, Input } from "@ds/components/index.ts";
import { ApiError, api, getServerUrl, setServerUrl, type User } from "../api";

interface AuthScreenProps {
  onAuth: (user: User, token: string) => void;
  theme: "dark" | "light" | "winamp";
  onToggleTheme: () => void;
}

function nextThemeIcon(theme: AuthScreenProps["theme"]): string {
  return theme === "dark" ? "☀️" : theme === "light" ? "🎛️" : "🌙";
}

type Mode = "login" | "register" | "forgot" | "reset";

export function AuthScreen({ onAuth, theme, onToggleTheme }: AuthScreenProps) {
  // Si llegás desde el link del mail (?token=...), arrancamos en "reset".
  const [resetToken, setResetToken] = useState(
    () => new URLSearchParams(window.location.search).get("token") || "",
  );
  const [mode, setMode] = useState<Mode>(() => (resetToken ? "reset" : "login"));
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [serverUrl, setServerUrlState] = useState(() => getServerUrl());
  const [error, setError] = useState<string | null>(null);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDoneMsg(null);
    // La URL del servidor manda sobre el resto de las llamadas (API y WS).
    setServerUrl(serverUrl);
    setLoading(true);
    try {
      if (mode === "reset") {
        if (newPassword !== confirmPassword) {
          setError("Las contraseñas nuevas no coinciden.");
          return;
        }
        await api.resetPassword(resetToken, newPassword);
        setResetToken("");
        window.history.replaceState({}, "", window.location.pathname);
        setNewPassword("");
        setConfirmPassword("");
        setMode("login");
        setDoneMsg("Contraseña actualizada. Ya podés ingresar con la nueva.");
        return;
      }
      if (mode === "forgot") {
        await api.forgotPassword(email.trim());
        setMode("login");
        setDoneMsg("Si ese email está registrado, te enviamos un link para restablecer la contraseña (vence en 1 hora).");
        return;
      }
      const res =
        mode === "login"
          ? await api.login(username.trim(), password)
          : await api.register(username.trim(), password, displayName.trim(), email.trim());
      onAuth(res.user, res.token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Algo salió mal, probá de nuevo.");
    } finally {
      setLoading(false);
    }
  }

  const subtitle =
    mode === "login" ? "¡Qué bueno verte de nuevo!"
    : mode === "register" ? "Creá tu cuenta para empezar"
    : mode === "forgot" ? "Te enviamos un link a tu mail"
    : "Restablecé tu contraseña";

  const submitLabel =
    mode === "login" ? "Ingresar"
    : mode === "register" ? "Crear cuenta"
    : mode === "forgot" ? "Enviarme el link"
    : "Restablecer contraseña";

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
          <h1>DSlite</h1>
          <p>{subtitle}</p>
        </div>

        <Card padded>
          <div className="auth-mode-toggle" role="tablist" aria-label="Ingresar o registrarse">
            <Button
              type="button"
              variant={mode === "login" || mode === "forgot" || mode === "reset" ? "primary" : "ghost"}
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
          {doneMsg && (
            <Alert tone="success" title="Listo" onDismiss={() => setDoneMsg(null)}>
              {doneMsg}
            </Alert>
          )}

          <form className="auth-form" onSubmit={handleSubmit}>
            {(mode === "login" || mode === "register") && (
              <>
                {mode === "register" && (
                  <Input
                    label="Email"
                    requiredMark
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    hint="Lo usamos solo para restablecer tu contraseña."
                  />
                )}
                <Input
                  label={mode === "register" ? "Nombre de usuario" : "Usuario"}
                  requiredMark
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  hint={mode === "register" ? "Tu nombre dentro de la app. 3-32 caracteres: letras, números, _ . -" : undefined}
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
              </>
            )}

            {mode === "forgot" && (
              <Input
                label="Email"
                requiredMark
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                hint="Te mandamos un link para crear una contraseña nueva (vence en 1 hora)."
              />
            )}

            {(mode === "login" || mode === "register") && (
              <Input
                label="Contraseña"
                requiredMark
                type="password"
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                hint={mode === "register" ? "Mínimo 8 caracteres" : undefined}
              />
            )}

            {mode === "reset" && (
              <>
                <Input
                  label="Nueva contraseña"
                  requiredMark
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  hint="Mínimo 8 caracteres"
                />
                <Input
                  label="Confirmar nueva contraseña"
                  requiredMark
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </>
            )}

            <Input
              label="Servidor"
              type="text"
              inputMode="url"
              autoComplete="off"
              value={serverUrl}
              onChange={(e) => setServerUrlState(e.target.value)}
              placeholder="https://dslite-xxxx.onrender.com"
              hint="Opcional: vacío = el mismo servidor que sirvió esta página."
            />
            <Button type="submit" loading={loading} className="auth-submit">
              {submitLabel}
            </Button>
            {mode === "login" && (
              <Button
                type="button" variant="ghost" size="sm"
                onClick={() => { setMode("forgot"); setError(null); }}
              >
                ¿Olvidaste tu contraseña?
              </Button>
            )}
            {(mode === "forgot" || mode === "reset") && (
              <Button
                type="button" variant="ghost" size="sm"
                onClick={() => { setMode("login"); setError(null); }}
              >
                Volver a ingresar
              </Button>
            )}
          </form>
        </Card>

        <p className="auth-footnote">
          ¿Primera vez? Registrate con email, usuario y contraseña (mín. 8).
          El usuario no se puede repetir.<br />
          La API tiene que estar corriendo en el puerto 3000.
        </p>
      </div>
    </div>
  );
}
