import { execFileSync } from "node:child_process";
import console from "node:console";
import fs from "node:fs";
import process from "node:process";

const secretsDir = "/var/lib/chronograph/secrets";
const jwtPath = `${secretsDir}/jwt_active.pem`;
const sessionPath = `${secretsDir}/session_secret`;

function runAdmin(args) {
  return execFileSync(process.execPath, ["dist/cli/admin.js", ...args], {
    encoding: "utf8",
    env: process.env,
  });
}

// Generate Ed25519 signing key & session secret only on first boot (0600); never rotate existing keys on restart.
if (!fs.existsSync(jwtPath) || !fs.existsSync(sessionPath)) {
  const bundle = JSON.parse(runAdmin(["keygen", "--json"]));
  if (!fs.existsSync(jwtPath)) {
    fs.writeFileSync(jwtPath, bundle.jwtActiveKeyPem, { mode: 0o600 });
  }
  if (!fs.existsSync(sessionPath)) {
    fs.writeFileSync(sessionPath, bundle.sessionSecret, { mode: 0o600 });
  }
  console.log(`Initialized persistent Ed25519 JWT key and session secret in ${secretsDir}`);
} else {
  console.log(`Reusing existing secrets in ${secretsDir}`);
}

console.log(runAdmin(["migrate"]).trim());
console.log(
  runAdmin([
    "setup-roles",
    "--api-password",
    process.env.DB_API_PASSWORD ?? "",
    "--system-password",
    process.env.DB_SYSTEM_PASSWORD ?? "",
  ]).trim(),
);

const tenantOut = JSON.parse(
  runAdmin(["tenant", "create", "--slug", process.env.DEFAULT_TENANT_SLUG ?? "default", "--json"]),
);
const tenantId = tenantOut.tenant.id;
console.log(`Tenant ready: ${tenantOut.tenant.slug} (${tenantId})`);

// Provision the initial Dex administrator only if not already present so subsequent RBAC
// downgrades or role revocations are never overwritten on restart.
const existingUsers = JSON.parse(
  runAdmin(["user", "list", "--tenant-id", tenantId, "--json"]),
).users;
const adminSub = process.env.DEX_ADMIN_OIDC_SUB ?? "";
if (adminSub && !existingUsers.some((u) => u.oidcSub === adminSub)) {
  console.log(
    runAdmin([
      "user",
      "upsert",
      "--tenant-id",
      tenantId,
      "--oidc-sub",
      adminSub,
      "--email",
      process.env.DEX_ADMIN_EMAIL ?? "admin@chronograph.local",
      "--roles",
      "tenant_admin,operator,finance_approver,viewer",
    ]).trim(),
  );
} else {
  console.log("Initial admin user already provisioned; preserving existing RBAC memberships.");
}
