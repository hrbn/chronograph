import {
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { hashWorkerSecret } from "@chronograph/control-plane";
import { createPgPool, runMigrations, startWorkflowRun } from "@chronograph/db";
import { defaultPayloadCodec } from "@chronograph/protocol";

const DEMO_TENANT_ID = "00000000-0000-4000-8000-000000000001";
const DEMO_TENANT_SLUG = "demo-acme";
const DEMO_WEBHOOK_SECRET = "demo-webhook-secret";
const DEMO_PASSWORD = "DemoPassword123!";

const DEMO_USERS = [
  {
    email: "admin@demo.local",
    roles: ["tenant_admin", "operator", "finance_approver", "viewer"],
  },
  {
    email: "approver@demo.local",
    roles: ["finance_approver", "viewer"],
  },
  {
    email: "operator@demo.local",
    roles: ["operator", "viewer"],
  },
  {
    email: "viewer@demo.local",
    roles: ["viewer"],
  },
] as const;

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length < 2) return {};
  return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
}

async function ensureCognitoUser(
  cognito: CognitoIdentityProviderClient,
  userPoolId: string,
  clientId: string,
  email: string,
): Promise<string> {
  try {
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: userPoolId,
        Username: email,
        UserAttributes: [
          { Name: "email", Value: email },
          { Name: "email_verified", Value: "true" },
        ],
        MessageAction: "SUPPRESS",
      }),
    );
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (!name.includes("UsernameExists")) {
      throw err;
    }
  }

  await cognito.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: userPoolId,
      Username: email,
      Password: DEMO_PASSWORD,
      Permanent: true,
    }),
  );

  // Prefer the exact `sub` emitted in Cognito's IdToken so OIDC lookup matches 1:1
  try {
    const authRes = await cognito.send(
      new InitiateAuthCommand({
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: clientId,
        AuthParameters: { USERNAME: email, PASSWORD: DEMO_PASSWORD },
      }),
    );
    const idToken = authRes.AuthenticationResult?.IdToken;
    if (idToken) {
      const claims = decodeJwtPayload(idToken);
      if (typeof claims.sub === "string" && claims.sub.length > 0) {
        return claims.sub;
      }
    }
  } catch {
    // Fallback to AdminGetUser attribute
  }

  const userRes = await cognito.send(
    new AdminGetUserCommand({ UserPoolId: userPoolId, Username: email }),
  );
  const subAttr = userRes.UserAttributes?.find((a) => a.Name === "sub")?.Value;
  if (!subAttr) {
    throw new Error(`Could not determine Cognito sub for ${email}`);
  }
  return subAttr;
}

async function main(): Promise<void> {
  const databaseUrlAdmin = process.env.DATABASE_URL_ADMIN;
  const dbApiPassword = process.env.DB_API_PASSWORD ?? "chronograph_api_pass";
  const dbSystemPassword = process.env.DB_SYSTEM_PASSWORD ?? "chronograph_system_pass";
  const flociEndpoint = process.env.FLOCI_ENDPOINT ?? "http://localhost:4566";
  const awsRegion = process.env.AWS_REGION ?? "us-east-1";
  const userPoolId = process.env.COGNITO_USER_POOL_ID;
  const clientId = process.env.COGNITO_CLIENT_ID;

  if (!databaseUrlAdmin) {
    throw new Error("DATABASE_URL_ADMIN is required");
  }
  if (!userPoolId || !clientId) {
    throw new Error("COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID are required");
  }

  console.log("==> Running PostgreSQL 17 migrations...");
  const pool = createPgPool(databaseUrlAdmin, 5);
  try {
    await runMigrations(pool);

    // Configure least-privilege API role and BYPASSRLS system role login passwords
    await pool.query(`ALTER ROLE chronograph_api WITH LOGIN PASSWORD '${dbApiPassword.replace(/'/g, "''")}'`);
    await pool.query(`ALTER ROLE chronograph_system WITH LOGIN PASSWORD '${dbSystemPassword.replace(/'/g, "''")}'`);

    console.log("==> Seeding tenant demo-acme...");
    await pool.query(
      `INSERT INTO chronograph.tenants (id, slug, webhook_secret)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET slug = EXCLUDED.slug, webhook_secret = EXCLUDED.webhook_secret`,
      [DEMO_TENANT_ID, DEMO_TENANT_SLUG, DEMO_WEBHOOK_SECRET],
    );

    const cognito = new CognitoIdentityProviderClient({
      region: awsRegion,
      endpoint: flociEndpoint,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "test",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "test",
      },
    });

    console.log("==> Seeding Cognito users and PostgreSQL RBAC memberships...");
    for (const u of DEMO_USERS) {
      const sub = await ensureCognitoUser(cognito, userPoolId, clientId, u.email);
      const userRes = await pool.query<{ id: string }>(
        `INSERT INTO chronograph.users (tenant_id, oidc_sub, email)
         VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, oidc_sub) DO UPDATE SET email = EXCLUDED.email
         RETURNING id`,
        [DEMO_TENANT_ID, sub, u.email],
      );
      const userId = userRes.rows[0]!.id;
      for (const role of u.roles) {
        await pool.query(
          `INSERT INTO chronograph.tenant_memberships (user_id, tenant_id, role)
           VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING`,
          [userId, DEMO_TENANT_ID, role],
        );
      }
      console.log(`    Seeded user ${u.email} (sub=${sub}, roles=${u.roles.join(",")})`);
    }

    console.log("==> Seeding worker_clients (demo-worker-live & demo-worker-shadow)...");
    const workerClients = [
      {
        clientId: "demo-worker-live",
        secret: "demo-worker-live-secret",
        queues: ["payments", "default"],
        mode: "live",
      },
      {
        clientId: "demo-worker-shadow",
        secret: "demo-worker-shadow-secret",
        queues: ["payments", "default"],
        mode: "shadow",
      },
    ];
    for (const wc of workerClients) {
      await pool.query(
        `INSERT INTO chronograph.worker_clients (
           client_id, tenant_id, namespace, secret_hash, allowed_queues, allowed_queue_mode
         ) VALUES ($1, $2, 'default', $3, $4, $5)
         ON CONFLICT (client_id) DO UPDATE
           SET secret_hash = EXCLUDED.secret_hash,
               allowed_queues = EXCLUDED.allowed_queues,
               allowed_queue_mode = EXCLUDED.allowed_queue_mode`,
        [wc.clientId, DEMO_TENANT_ID, hashWorkerSecret(wc.secret), wc.queues, wc.mode],
      );
    }

    console.log("==> Seeding sample vendor-payout runs...");
    const seedRuns = [
      {
        workflowId: "seed-payout-ok-001",
        idem: "seed-idem-ok-001",
        input: {
          invoiceId: "inv-seed-001",
          vendorId: "vendor-acme",
          amountCents: 45_000,
          iban: "DE89370400440532013000",
          simulateDelayMs: 150,
        },
      },
      {
        workflowId: "seed-payout-fail-002",
        idem: "seed-idem-fail-002",
        input: {
          invoiceId: "inv-seed-fail-002",
          vendorId: "vendor-globex",
          amountCents: 55_000,
          iban: "INVALID-IBAN-FOR-FORK-DEMO",
          simulateDelayMs: 150,
        },
      },
    ];
    for (const s of seedRuns) {
      await startWorkflowRun(pool, {
        tenantId: DEMO_TENANT_ID,
        namespace: "default",
        workflowName: "vendor-payout",
        workflowId: s.workflowId,
        queueName: "payments",
        idempotencyKey: s.idem,
        input: defaultPayloadCodec.encode(s.input),
      });
    }

    console.log("==> Seed complete!");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("seed-demo failed:", err);
  process.exit(1);
});
