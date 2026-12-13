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
  const [mode, setMode] = useState<"login" | "register" | "reset">("login");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryCodeInput, setRecoveryCodeInput] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [shownRecoveryCode, setShownRecoveryCode] = useState<string | null>(null);
  const [pendingAuth, setPendingAuth] = useState<{ user: User; token: string } | null>(null);
  const [serverUrl, setServerUrlState] = useState(() => getServerUrl());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    // La URL del servidor manda sobre el resto de las llamadas (API y WS).
    setServerUrl(serverUrl);
    if (mode === "reset") {
      if (newPassword !== confirmPassword) {
        setError("Las contraseñas nuevas no coinciden.");
        return;
      }
      setLoading(true);
      try {
        const res = await api.resetPassword(username.trim(), recoveryCodeInput.trim(), newPassword);
        setPendingAuth(null);
        setShownRecoveryCode(res.recovery_code);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Algo salió mal, probá de nuevo.");
      } finally {
        setLoading(false);
      }
      return;
    }
    setLoading(true);
    try {
      const res: AuthResponse =
        mode === "login"
          ? await api.login(username.trim(), password)
          : await api.register(username.trim(), password, displayName.trim());
      if (mode === "register" && res.recovery_code) {
        // Mostrar el código una sola vez antes de entrar.
        setPendingAuth({ user: res.user, token: res.token });
        setShownRecoveryCode(res.recovery_code);
        return;
      }
      onAuth(res.user, res.token);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Algo salió mal, probá de nuevo.");
    } finally {
      setLoading(false);
    }
  }

  if (shownRecoveryCode) {
    return (
      <div className="auth-screen">
        <div className="auth-box">
          <div className="auth-brand">
            <span className="auth-logo" aria-hidden="true">🔑</span>
            <h1>Guardá tu código</h1>
            <p>Es tu llave para restablecer la contraseña si la olvidás. Se muestra una sola vez.</p>
          </div>
          <Card padded>
            <p className="recovery-code-display">{shownRecoveryCode}</p>
            <Alert tone="warning" title="No lo pierdas">
              Sin este código no podemos restablecer tu contraseña (no hay email asociado).
              Guardalo en un lugar seguro.
            </Alert>
            <div className="auth-form">
              <Button
                type="button" className="auth-submit"
                onClick={() => {
                  const pending = pendingAuth;
                  setShownRecoveryCode(null);
                  setPendingAuth(null);
                  if (pending) onAuth(pending.user, pending.token);
                  else { setMode("login"); setPassword(""); setNewPassword(""); setConfirmPassword(""); }
                }}
              >
                {pendingAuth ? "Ya lo guardé, entrar" : "Ya lo guardé, ir a ingresar"}
              </Button>
            </div>
          </Card>
        </div>
      </div>
    );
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
          <h1>DSlite</h1>
          <p>
            {mode === "login"
              ? "¡Qué bueno verte de nuevo!"
              : mode === "register"
                ? "Creá tu cuenta para empezar"
                : "Restablecé tu contraseña con tu código de recuperación"}
          </p>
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
            {mode !== "reset" && (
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
                  label="Código de recuperación"
                  requiredMark
                  autoComplete="off"
                  value={recoveryCodeInput}
                  onChange={(e) => setRecoveryCodeInput(e.target.value)}
                  placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
                  hint="El que guardaste al registrarte (los guiones son opcionales)."
                />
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
              {mode === "login" ? "Ingresar" : mode === "register" ? "Crear cuenta" : "Restablecer contraseña"}
            </Button>
            {mode === "login" && (
              <Button
                type="button" variant="ghost" size="sm"
                onClick={() => { setMode("reset"); setError(null); }}
              >
                ¿Olvidaste tu contraseña?
              </Button>
            )}
            {mode === "reset" && (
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
          ¿Primera vez? Registrate con cualquier usuario y contraseña (mín. 8):
          vas a recibir un código de recuperación, guardalo.<br />
          La API tiene que estar corriendo en el puerto 3000.
        </p>
      </div>
    </div>
  );
}
