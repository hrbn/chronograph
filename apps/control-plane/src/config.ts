import { readFileSync } from "node:fs";
import { z } from "zod";
import { resolvePostgresUrlFromEnv } from "@hrbn/chronograph-db";

export const DEV_SESSION_SECRET_DEFAULT = "chronograph-dev-session-secret-change-me";

const booleanEnv = z
  .union([z.boolean(), z.string()])
  .default("false")
  .transform((v) => v === true || v === "true");

const EnvSchema = z.object({
  PORT: z.coerce.number().int().nonnegative().default(8080),
  HOST: z.string().default("0.0.0.0"),
  SCHEDULER_METRICS_PORT: z.coerce.number().int().nonnegative().default(9091),
  DATABASE_URL_API: z.string().min(1),
  DATABASE_URL_SYSTEM: z.string().min(1).optional(),
  REDIS_URL: z.string().min(1).optional(),
  CHRONOGRAPH_AUTH_MODE: z.enum(["dev", "oidc"]).default("dev"),
  CHRONOGRAPH_DEV_WORKER_TOKEN: z.string().default("dev-worker-token"),
  CHRONOGRAPH_DEV_TENANT_ID: z.string().uuid().optional(),
  CHRONOGRAPH_JWT_ACTIVE_KEY: z.string().min(1).optional(),
  CHRONOGRAPH_JWT_ACTIVE_KEY_FILE: z.string().min(1).optional(),
  CHRONOGRAPH_JWT_ACTIVE_KID: z.string().default("ed25519-active-1"),
  CHRONOGRAPH_JWT_PREVIOUS_PUBLIC_KEY: z.string().min(1).optional(),
  CHRONOGRAPH_JWT_PREVIOUS_KID: z.string().default("ed25519-prev-0"),
  CHRONOGRAPH_SESSION_SECRET: z.string().min(16).default(DEV_SESSION_SECRET_DEFAULT),
  CHRONOGRAPH_SESSION_SECRET_FILE: z.string().min(1).optional(),
  OIDC_ISSUER_EXTERNAL: z.string().url().optional(),
  OIDC_JWKS_INTERNAL_URL: z.string().url().optional(),
  OIDC_AUTHORIZE_URL: z.string().url().optional(),
  OIDC_TOKEN_INTERNAL_URL: z.string().url().optional(),
  COGNITO_ENDPOINT_INTERNAL_URL: z.string().url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  OIDC_PROVIDER_NAME: z.string().trim().min(1).default("SSO"),
  OIDC_REDIRECT_URI: z.string().url().default("http://localhost:8080/v1/auth/callback"),
  WEBAUTHN_RP_NAME: z.string().default("Chronograph"),
  WEBAUTHN_RP_ID: z.string().default("localhost"),
  WEBAUTHN_ORIGIN: z.string().url().default("http://localhost:8080"),
  RATE_LIMIT_API_PER_MIN: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_WEBHOOK_PER_MIN: z.coerce.number().int().positive().default(60),
  OAUTH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().max(86_400).default(900),
  ENABLE_DEMO_MODE: booleanEnv,
  ENABLE_DEMO_CHAOS: booleanEnv,
  AWS_REGION: z.string().default("us-east-1"),
  AWS_ENDPOINT_URL: z.string().url().optional(),
  ECS_CLUSTER_NAME: z.string().default("chronograph-cluster"),
  ECS_WORKER_SERVICE_NAME: z.string().default("worker-live"),
  WEB_DIST_DIR: z.string().min(1).optional(),
  JAEGER_UI_URL: z.string().url().default("http://localhost:16686"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type ControlPlaneConfig = z.infer<typeof EnvSchema>;

function resolveSecretValue(
  env: NodeJS.ProcessEnv,
  directKey: string,
  fileKey: string,
): string | undefined {
  const directRaw = env[directKey];
  if (typeof directRaw === "string" && directRaw.trim().length > 0) {
    return directRaw.trim();
  }
  const filePathRaw = env[fileKey];
  if (typeof filePathRaw === "string" && filePathRaw.trim().length > 0) {
    const filePath = filePathRaw.trim();
    let contents: string;
    try {
      contents = readFileSync(filePath, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read ${fileKey} (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const trimmed = contents.trim();
    if (trimmed.length === 0) {
      throw new Error(`${fileKey} (${filePath}) is empty`);
    }
    return trimmed;
  }
  return undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControlPlaneConfig {
  const databaseUrlApi = resolvePostgresUrlFromEnv(env, {
    urlKey: "DATABASE_URL_API",
    userKey: "DB_API_USER",
    defaultUser: "chronograph_api",
    passwordKey: "DB_API_PASSWORD",
  });
  const jwtActiveKey = resolveSecretValue(
    env,
    "CHRONOGRAPH_JWT_ACTIVE_KEY",
    "CHRONOGRAPH_JWT_ACTIVE_KEY_FILE",
  );
  const sessionSecret = resolveSecretValue(
    env,
    "CHRONOGRAPH_SESSION_SECRET",
    "CHRONOGRAPH_SESSION_SECRET_FILE",
  );

  const normalizedEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(databaseUrlApi !== undefined ? { DATABASE_URL_API: databaseUrlApi } : {}),
    ...(jwtActiveKey !== undefined ? { CHRONOGRAPH_JWT_ACTIVE_KEY: jwtActiveKey } : {}),
    ...(sessionSecret !== undefined ? { CHRONOGRAPH_SESSION_SECRET: sessionSecret } : {}),
  };

  const parsed = EnvSchema.parse(normalizedEnv);
  if (
    parsed.CHRONOGRAPH_AUTH_MODE === "oidc" &&
    (sessionSecret === undefined || parsed.CHRONOGRAPH_SESSION_SECRET === DEV_SESSION_SECRET_DEFAULT)
  ) {
    throw new Error(
      "CHRONOGRAPH_SESSION_SECRET (or CHRONOGRAPH_SESSION_SECRET_FILE) must be explicitly set to a non-default secret when CHRONOGRAPH_AUTH_MODE=oidc",
    );
  }
  return parsed;
}

const SchedulerEnvSchema = z.object({
  HOST: z.string().default("0.0.0.0"),
  SCHEDULER_METRICS_PORT: z.coerce.number().int().positive().default(9091),
  DATABASE_URL_SYSTEM: z.string().min(1),
  REDIS_URL: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type SchedulerConfig = z.infer<typeof SchedulerEnvSchema>;

export function loadSchedulerConfig(env: NodeJS.ProcessEnv = process.env): SchedulerConfig {
  const databaseUrlSystem = resolvePostgresUrlFromEnv(env, {
    urlKey: "DATABASE_URL_SYSTEM",
    userKey: "DB_SYSTEM_USER",
    defaultUser: "chronograph_system",
    passwordKey: "DB_SYSTEM_PASSWORD",
  });
  return SchedulerEnvSchema.parse({
    ...env,
    ...(databaseUrlSystem !== undefined ? { DATABASE_URL_SYSTEM: databaseUrlSystem } : {}),
  });
}
