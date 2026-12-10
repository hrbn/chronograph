import { useEffect, useRef, useState } from "react";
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
import { WorkersPage } from "./pages/WorkersPage";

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
          — or sign in directly (Floci Cognito direct sign-in) —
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

function AccountMenu({
  email,
  roles,
  onSignOut,
}: {
  email: string;
  roles: string[];
  onSignOut: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const initial = (email.trim()[0] ?? "?").toUpperCase();

  return (
    <div className="account-menu-wrap" ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`account-trigger ${open ? "open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="account-avatar" aria-hidden="true">
          {initial}
        </span>
        <span className="mono">{email}</span>
        <svg
          className="account-chevron"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4 6.25L8 10.25L12 6.25"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        <div className="account-dropdown" role="menu" aria-label="Account menu">
          <div className="account-dropdown-section">
            <div className="account-dropdown-label">Signed in as</div>
            <div className="mono account-dropdown-email">{email}</div>
            {roles.length > 0 && (
              <>
                <div className="account-dropdown-label" style={{ marginTop: 12 }}>
                  Roles
                </div>
                <div className="account-roles">
                  {roles.map((r) => (
                    <span key={r} className="badge badge-neutral">
                      {r}
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>
          <div className="account-dropdown-divider" />
          <div className="account-dropdown-actions">
            <button
              type="button"
              role="menuitem"
              className="account-menu-item account-menu-item-danger"
              onClick={() => {
                setOpen(false);
                void onSignOut();
              }}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M6.5 2.5H3.5C2.95 2.5 2.5 2.95 2.5 3.5V12.5C2.5 13.05 2.95 13.5 3.5 13.5H6.5M10.5 11.25L13.75 8L10.5 4.75M13.5 8H6"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>Sign out</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function RootLayout() {
  const qc = useQueryClient();
  const meQuery = useQuery({
    queryKey: ["auth-me"],
    queryFn: () => api.getMe(),
  });

  const isAuthenticated = Boolean(meQuery.data?.authenticated);

  const pendingApprovalsQuery = useQuery({
    queryKey: ["approvals", "PENDING"],
    queryFn: () => api.listApprovals({ status: "PENDING" }),
    enabled: isAuthenticated,
    refetchInterval: 5_000,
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
  const pendingApprovalCount = pendingApprovalsQuery.data?.approvals.length ?? 0;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="row" style={{ gap: 20 }}>
          <Link to="/" className="brand" style={{ textDecoration: "none" }}>
            <span className="brand-dot" />
            <span>Chronograph</span>
          </Link>
          <nav className="nav-links" aria-label="Primary navigation">
            <Link
              to="/"
              className="nav-link"
              activeProps={{ className: "nav-link active" }}
              activeOptions={{ exact: true }}
            >
              Run Explorer
            </Link>
            <Link
              to="/approvals"
              className="nav-link"
              activeProps={{ className: "nav-link active" }}
            >
              <span>Approval Inbox</span>
              {pendingApprovalCount > 0 && (
                <span
                  className="nav-badge nav-badge-warn"
                  aria-label={`${pendingApprovalCount} pending`}
                >
                  {pendingApprovalCount}
                </span>
              )}
            </Link>
            <Link
              to="/workers"
              className="nav-link"
              activeProps={{ className: "nav-link active" }}
            >
              Workers
            </Link>
          </nav>
        </div>

        <AccountMenu
          email={me.email}
          roles={me.roles}
          onSignOut={async () => {
            await api.logout();
            void qc.invalidateQueries({ queryKey: ["auth-me"] });
          }}
        />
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

const workersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workers",
  component: WorkersPage,
});

const routeTree = rootRoute.addChildren([indexRoute, runDetailRoute, approvalsRoute, workersRoute]);

const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return <RouterProvider router={router} />;
}
