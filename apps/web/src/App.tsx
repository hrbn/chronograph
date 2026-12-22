import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { api } from "./api/client";
import { ApprovalsPage } from "./pages/ApprovalsPage";
import { RunDetailPage } from "./pages/RunDetailPage";
import { RunsPage } from "./pages/RunsPage";

function LoginGate({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [email, setEmail] = useState("admin@demo.local");
  const [password, setPassword] = useState("DemoPassword123!");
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

        <a href="/v1/auth/login" className="btn btn-primary" style={{ textAlign: "center" }}>
          Sign in via Cognito OIDC (PKCE)
        </a>

        <div className="muted" style={{ textAlign: "center", fontSize: 12 }}>
          — or sign in directly (Floci Cognito USER_PASSWORD_AUTH) —
        </div>

        <form className="stack" onSubmit={(e) => void handlePasswordLogin(e)}>
          <label className="stack" style={{ gap: 4 }}>
            <span className="muted" style={{ fontSize: 12 }}>
              Email
            </span>
            <input
              type="email"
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
      </div>
    </div>
  );
}

function RootLayout() {
  const qc = useQueryClient();
  const meQuery = useQuery({
    queryKey: ["auth-me"],
    queryFn: () => api.getMe(),
  });

  if (meQuery.isLoading) {
    return <div className="main-container muted">Connecting to Chronograph Control Plane…</div>;
  }

  if (!meQuery.data?.authenticated) {
    return (
      <LoginGate
        onLoggedIn={() => {
          void qc.invalidateQueries({ queryKey: ["auth-me"] });
        }}
      />
    );
  }

  const me = meQuery.data;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="row" style={{ gap: 20 }}>
          <Link to="/" className="brand" style={{ textDecoration: "none" }}>
            <span className="brand-dot" />
            <span>Chronograph</span>
          </Link>
          <nav className="nav-links">
            <Link
              to="/"
              className="nav-link"
              activeProps={{ className: "nav-link active" }}
              activeOptions={{ exact: true }}
            >
              Runs & Chaos
            </Link>
            <Link
              to="/approvals"
              className="nav-link"
              activeProps={{ className: "nav-link active" }}
            >
              Approval Inbox
            </Link>
          </nav>
        </div>

        <div className="row">
          <span className="mono muted" style={{ fontSize: 12 }}>
            {me.email}
          </span>
          {me.roles.map((r) => (
            <span key={r} className="badge badge-neutral">
              {r}
            </span>
          ))}
          <button
            type="button"
            className="btn"
            onClick={async () => {
              await api.logout();
              void qc.invalidateQueries({ queryKey: ["auth-me"] });
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="main-container">
        <Outlet />
      </main>
    </div>
  );
}

const rootRoute = createRootRoute({
  component: RootLayout,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: RunsPage,
});

const runDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  component: RunDetailPage,
});

const approvalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/approvals",
  component: ApprovalsPage,
});

const routeTree = rootRoute.addChildren([indexRoute, runDetailRoute, approvalsRoute]);

const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return <RouterProvider router={router} />;
}
