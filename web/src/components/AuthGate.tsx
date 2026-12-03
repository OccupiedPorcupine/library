import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { authApi, lastSession, UNAUTHORIZED_EVENT, type AuthStatus } from "../lib/auth";

/** Shows the app once signed in; otherwise the setup screen (first run) or the login page. */
export function AuthGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [failed, setFailed] = useState(false);

  const refresh = () =>
    authApi
      .status()
      .then((s) => (setStatus(s), setFailed(false)))
      .catch(() => {
        // Can't reach the server: trust the last signed-in session so kept books open offline (#13).
        const user = lastSession();
        if (user) setStatus((s) => s ?? { setupRequired: false, authenticated: true, username: user });
        else setFailed(true);
      });

  useEffect(() => {
    void refresh();
    // Any API call that gets a 401 sends us back to the login page.
    const lost = () => setStatus((s) => (s ? { ...s, authenticated: false } : s));
    addEventListener(UNAUTHORIZED_EVENT, lost);
    // Back online: ask the server whether the remembered session is still good.
    const again = () => void refresh();
    addEventListener("online", again);
    return () => (removeEventListener(UNAUTHORIZED_EVENT, lost), removeEventListener("online", again));
  }, []);

  if (failed && !status) {
    return (
      <main className="auth">
        <div className="auth__card">
          <h1 className="auth__title">Library</h1>
          <p className="auth__hint">Can't reach the server.</p>
          <button type="button" className="btn btn--primary" onClick={() => void refresh()}>
            Try again
          </button>
        </div>
      </main>
    );
  }
  if (!status) return null;
  if (status.authenticated) return <>{children}<SendQueued /></>;
  return <LoginForm setup={status.setupRequired} onDone={() => void refresh()} />;
}

function LoginForm({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (setup && password !== confirm) return setError("The passwords don't match.");
    setBusy(true);
    try {
      await (setup ? authApi.setup : authApi.login)(username.trim(), password);
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <form className="auth__card" onSubmit={submit}>
        <h1 className="auth__title">{setup ? "Set up your library" : "Welcome back"}</h1>
        <p className="auth__hint">
          {setup ? "Create the one account that can open this library. You only do this once." : "Sign in to open your library."}
        </p>
        <label className="field">
          <span className="field__label">Username</span>
          <input
            className="field__input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            required
            autoFocus
          />
        </label>
        <label className="field">
          <span className="field__label">Password</span>
          <input
            className="field__input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={setup ? "new-password" : "current-password"}
            minLength={setup ? 8 : undefined}
            required
          />
        </label>
        {setup && (
          <label className="field">
            <span className="field__label">Repeat password</span>
            <input
              className="field__input"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              required
            />
            <span className="auth__hint">At least 8 characters.</span>
          </label>
        )}
        {error && (
          <p className="auth__error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn--primary auth__submit" disabled={busy}>
          {busy ? "One moment…" : setup ? "Create account" : "Sign in"}
        </button>
      </form>
    </main>
  );
}

/** Signed in: lets changes that were waiting for a sign-in go out (#13). */
function SendQueued() {
  useEffect(() => void import("../lib/outbox").then((o) => o.signedIn()), []);
  return null;
}
