import { useState } from "react";
import { api, type UiConfigResponse } from "../api/client";

export function LoginGate({
  uiConfig,
  onLoggedIn,
}: {
  uiConfig: UiConfigResponse;
  onLoggedIn: () => void;
}) {
  const [email, setEmail] = useState(() => (uiConfig.demoMode ? "admin@demo.local" : ""));
  const [password, setPassword] = useState(() => (uiConfig.demoMode ? "DemoPassword123!" : ""));
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await api.loginWithPassword(email, password);
      onLoggedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div className="card stack" style={{ width: "100%", maxWidth: 420 }}>
        <div className="brand">
          <span className="brand-dot" />
          <span>Chronograph Console</span>
        </div>
        <div className="muted">
          Sign in with your tenant account to inspect workflow timelines, launch shadow forks, and
          authorize Passkey approval gates.
        </div>

        {uiConfig.oidcEnabled && (
          <a href="/v1/auth/login" className="btn btn-primary" style={{ textAlign: "center" }}>
            Sign in with {uiConfig.oidcProviderName}
          </a>
        )}

        {uiConfig.oidcEnabled && uiConfig.passwordLoginEnabled && (
          <div className="muted" style={{ textAlign: "center", fontSize: 12 }}>
            — or sign in with email and password —
          </div>
        )}

        {uiConfig.passwordLoginEnabled && (
          <form className="stack" onSubmit={(e) => void handlePasswordLogin(e)}>
            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Email
              </span>
              <input
                type="email"
                autoComplete="email"
                className="input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <label className="stack" style={{ gap: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                Password
              </span>
              <input
                type="password"
                autoComplete="current-password"
                className="input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {error && <div className="banner banner-danger">{error}</div>}
            <button type="submit" className="btn" disabled={loading}>
              {loading ? "Signing in…" : "Sign in with Email & Password"}
            </button>
          </form>
        )}

        {!uiConfig.oidcEnabled && !uiConfig.passwordLoginEnabled && (
          <div className="banner banner-info" style={{ marginBottom: 0 }}>
            Authentication is not configured on this Control Plane instance. Contact your
            administrator.
          </div>
        )}
      </div>
    </div>
  );
}
