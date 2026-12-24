#!/usr/bin/env node
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type pg from "pg";
import {
  createApiKey,
  createOAuthClient,
  createPgPool,
  createWorkerClient,
  listApiKeys,
  listOAuthClients,
  listTenantUsers,
  listWorkerClients,
  pinDbRoleToTenant,
  resolvePostgresUrlFromEnv,
  revokeApiKey,
  revokeOAuthClient,
  revokeWorkerClient,
  rotateTenantWebhookSecret,
  runMigrations,
  setupDatabaseRoles,
  unpinDbRole,
  upsertTenant,
  upsertTenantUser,
  withRoleTx,
} from "@hrbn/chronograph-db";
import { isUuid, QUEUE_MODES, type QueueMode } from "@hrbn/chronograph-protocol";

export interface CliIo {
  stdout: (msg: string) => void;
  stderr: (msg: string) => void;
}

export interface ParsedCliArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

interface CommandContext {
  flags: Record<string, string | boolean>;
  env: NodeJS.ProcessEnv;
  io: CliIo;
  asJson: boolean;
}

type CommandGroup = "offline" | "admin" | "system";

interface CliCommandEntry {
  command: string;
  subcommand?: string;
  group: CommandGroup;
  usage: string;
  run: (ctx: CommandContext) => Promise<void>;
}

const CLI_POOL_MAX = 3;
const BOOLEAN_FLAGS = new Set(["json", "help", "h", "append-roles"]);
const QUEUE_MODE_SET = new Set<string>(QUEUE_MODES);

function isQueueMode(value: string): value is QueueMode {
  return QUEUE_MODE_SET.has(value);
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unknown short flag: ${token}`);
    }
    const stripped = token.slice(2);
    const eqIdx = stripped.indexOf("=");
    if (eqIdx !== -1) {
      const key = stripped.slice(0, eqIdx);
      const val = stripped.slice(eqIdx + 1);
      flags[key] = BOOLEAN_FLAGS.has(key) ? val !== "false" : val;
      continue;
    }
    if (BOOLEAN_FLAGS.has(stripped)) {
      flags[stripped] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for flag --${stripped}`);
    }
    flags[stripped] = next;
    i += 1;
  }

  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function requireStringFlag(flags: Record<string, string | boolean>, name: string): string {
  const val = getStringFlag(flags, name);
  if (!val) {
    throw new Error(`Missing required flag --${name}`);
  }
  return val;
}

function requireUuidFlag(flags: Record<string, string | boolean>, name: string): string {
  const val = requireStringFlag(flags, name);
  if (!isUuid(val)) {
    throw new Error(`Flag --${name} must be a valid UUID (got "${val}")`);
  }
  return val;
}

function parseCsvList(raw: string, flagName: string): string[] {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw new Error(`Flag --${flagName} must contain at least one value`);
  }
  return items;
}

export function resolveAdminDatabaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  return resolvePostgresUrlFromEnv(env, {
    urlKey: "DATABASE_URL_ADMIN",
    userKey: "DB_ADMIN_USER",
    passwordKey: "DB_ADMIN_PASSWORD",
  });
}

export function resolveSystemOrAdminDatabaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  return (
    env.DATABASE_URL_SYSTEM?.trim() ||
    env.DATABASE_URL_ADMIN?.trim() ||
    resolvePostgresUrlFromEnv(env, {
      userKey: "DB_SYSTEM_USER",
      defaultUser: "chronograph_system",
      passwordKey: "DB_SYSTEM_PASSWORD",
    }) ||
    resolvePostgresUrlFromEnv(env, {
      userKey: "DB_ADMIN_USER",
      passwordKey: "DB_ADMIN_PASSWORD",
    })
  );
}

function requireAdminDatabaseUrl(env: NodeJS.ProcessEnv, command: string): string {
  const url = resolveAdminDatabaseUrl(env);
  if (!url) {
    throw new Error(
      `Command "${command}" requires DATABASE_URL_ADMIN (or DB_HOST/DB_NAME/DB_ADMIN_USER/DB_ADMIN_PASSWORD; DATABASE_URL_SYSTEM does not have privileges for migrations, role setup, or db_role_tenants).`,
    );
  }
  return url;
}

function requireSystemOrAdminDatabaseUrl(env: NodeJS.ProcessEnv, command: string): string {
  const url = resolveSystemOrAdminDatabaseUrl(env);
  if (!url) {
    throw new Error(
      `Command "${command}" requires DATABASE_URL_SYSTEM or DATABASE_URL_ADMIN (or DB_HOST/DB_NAME with DB_SYSTEM_PASSWORD or DB_ADMIN_USER/DB_ADMIN_PASSWORD).`,
    );
  }
  return url;
}

async function withCliPool<T>(connectionString: string, fn: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = createPgPool(connectionString, CLI_POOL_MAX);
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

export function generateKeygenBundle(): {
  jwtActiveKeyPem: string;
  jwtPublicKeyPem: string;
  sessionSecret: string;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    jwtActiveKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    jwtPublicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    sessionSecret: randomBytes(32).toString("hex"),
  };
}

export function formatCredentialStatus(
  cred: { revokedAt: string | null; expiresAt?: string | null },
  nowMs = Date.now(),
): string {
  if (cred.revokedAt) {
    return `REVOKED(${cred.revokedAt})`;
  }
  if (cred.expiresAt !== undefined && cred.expiresAt !== null && Date.parse(cred.expiresAt) <= nowMs) {
    return `EXPIRED(${cred.expiresAt})`;
  }
  return "ACTIVE";
}

export function isDirectEntrypoint(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
  } catch {
    return metaUrl === pathToFileURL(argv1).href;
  }
}

function emit(io: CliIo, asJson: boolean, data: unknown, humanText: string): void {
  io.stdout(asJson ? JSON.stringify(data, null, 2) : humanText);
}

const CLI_COMMANDS: readonly CliCommandEntry[] = [
  {
    command: "keygen",
    group: "offline",
    usage: "keygen [--json]",
    async run({ io, asJson }) {
      const bundle = generateKeygenBundle();
      emit(
        io,
        asJson,
        bundle,
        [
          "# Ed25519 JWT signing private key (CHRONOGRAPH_JWT_ACTIVE_KEY)",
          bundle.jwtActiveKeyPem.trimEnd(),
          "",
          "# Ed25519 public key (for key-rotation CHRONOGRAPH_JWT_PREVIOUS_PUBLIC_KEY)",
          bundle.jwtPublicKeyPem.trimEnd(),
          "",
          `CHRONOGRAPH_SESSION_SECRET=${bundle.sessionSecret}`,
        ].join("\n"),
      );
    },
  },
  {
    command: "migrate",
    group: "admin",
    usage: "migrate [--json]",
    async run({ env, io, asJson }) {
      const applied = await withCliPool(requireAdminDatabaseUrl(env, "migrate"), runMigrations);
      emit(
        io,
        asJson,
        { applied },
        applied.length > 0
          ? `Applied migrations: ${applied.join(", ")}`
          : "Database schema is already up to date.",
      );
    },
  },
  {
    command: "setup-roles",
    group: "admin",
    usage: "setup-roles [--api-password <pw>] [--system-password <pw>] [--json]",
    async run({ flags, env, io, asJson }) {
      const apiPassword = getStringFlag(flags, "api-password") ?? env.DB_API_PASSWORD;
      const systemPassword = getStringFlag(flags, "system-password") ?? env.DB_SYSTEM_PASSWORD;
      if (!apiPassword || !systemPassword) {
        throw new Error(
          "setup-roles requires --api-password (or DB_API_PASSWORD) and --system-password (or DB_SYSTEM_PASSWORD)",
        );
      }
      await withCliPool(requireAdminDatabaseUrl(env, "setup-roles"), (pool) =>
        setupDatabaseRoles(pool, { apiPassword, systemPassword }),
      );
      emit(
        io,
        asJson,
        { ok: true, roles: ["chronograph_api", "chronograph_system"] },
        "Enabled LOGIN and configured passwords for chronograph_api and chronograph_system.",
      );
    },
  },
  {
    command: "db-role",
    subcommand: "pin",
    group: "admin",
    usage: "db-role pin --role <pg-role> --tenant-id <uuid> [--json]",
    async run({ flags, env, io, asJson }) {
      const roleName = requireStringFlag(flags, "role");
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const pinned = await withCliPool(requireAdminDatabaseUrl(env, "db-role pin"), (pool) =>
        pinDbRoleToTenant(pool, { roleName, tenantId }),
      );
      emit(
        io,
        asJson,
        pinned,
        `Pinned PostgreSQL role "${pinned.roleName}" to tenant ${pinned.tenantId}.`,
      );
    },
  },
  {
    command: "db-role",
    subcommand: "unpin",
    group: "admin",
    usage: "db-role unpin --role <pg-role> [--json]",
    async run({ flags, env, io, asJson }) {
      const roleName = requireStringFlag(flags, "role");
      const removed = await withCliPool(requireAdminDatabaseUrl(env, "db-role unpin"), (pool) =>
        unpinDbRole(pool, roleName),
      );
      emit(
        io,
        asJson,
        { roleName, removed },
        removed
          ? `Unpinned PostgreSQL role "${roleName}".`
          : `No pin found for PostgreSQL role "${roleName}".`,
      );
    },
  },
  {
    command: "tenant",
    subcommand: "create",
    group: "system",
    usage: "tenant create --slug <slug> [--id <uuid>] [--webhook-secret <secret>] [--json]",
    async run({ flags, env, io, asJson }) {
      const slug = requireStringFlag(flags, "slug");
      const id = getStringFlag(flags, "id");
      if (id && !isUuid(id)) {
        throw new Error(`Flag --id must be a valid UUID (got "${id}")`);
      }
      const webhookSecret = getStringFlag(flags, "webhook-secret");
      const res = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "tenant create"),
        (pool) =>
          upsertTenant(pool, {
            ...(id !== undefined ? { id } : {}),
            slug,
            ...(webhookSecret !== undefined ? { webhookSecret } : {}),
          }),
      );
      const discloseSecret = res.created || webhookSecret !== undefined;
      const jsonPayload = discloseSecret
        ? { tenant: res.tenant, created: res.created, webhookSecret: res.webhookSecret }
        : { tenant: res.tenant, created: res.created };
      emit(
        io,
        asJson,
        jsonPayload,
        discloseSecret
          ? `Tenant ${res.tenant.slug} (${res.tenant.id})\nWebhook secret (save now): ${res.webhookSecret ?? "(none)"}`
          : `Tenant ${res.tenant.slug} (${res.tenant.id}) already exists (existing webhook secret preserved).`,
      );
    },
  },
  {
    command: "tenant",
    subcommand: "rotate-webhook-secret",
    group: "system",
    usage: "tenant rotate-webhook-secret --tenant-id <uuid> [--webhook-secret <secret>] [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const webhookSecret = getStringFlag(flags, "webhook-secret");
      const res = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "tenant rotate-webhook-secret"),
        (pool) => rotateTenantWebhookSecret(pool, tenantId, webhookSecret),
      );
      if (!res) throw new Error(`Tenant ${tenantId} not found`);
      emit(
        io,
        asJson,
        res,
        `Rotated webhook secret for tenant ${res.tenantId}\nWebhook secret (save now): ${res.webhookSecret}`,
      );
    },
  },
  {
    command: "user",
    subcommand: "upsert",
    group: "system",
    usage:
      "user upsert --tenant-id <uuid> --oidc-sub <sub> --email <email> --roles <r1,r2> [--append-roles] [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const oidcSub = requireStringFlag(flags, "oidc-sub");
      const email = requireStringFlag(flags, "email");
      const roles = parseCsvList(requireStringFlag(flags, "roles"), "roles");
      const replaceRoles = flags["append-roles"] !== true;
      const user = await withCliPool(requireSystemOrAdminDatabaseUrl(env, "user upsert"), (pool) =>
        withRoleTx(pool, "chronograph_system", (c) =>
          upsertTenantUser(c, { tenantId, oidcSub, email, roles, replaceRoles }),
        ),
      );
      emit(
        io,
        asJson,
        { user },
        `Upserted user ${user.email} (${user.id}, sub=${user.oidcSub}, roles=${user.roles.join(",")})`,
      );
    },
  },
  {
    command: "user",
    subcommand: "list",
    group: "system",
    usage: "user list --tenant-id <uuid> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const users = await withCliPool(requireSystemOrAdminDatabaseUrl(env, "user list"), (pool) =>
        withRoleTx(pool, "chronograph_system", (c) => listTenantUsers(c, tenantId)),
      );
      emit(
        io,
        asJson,
        { users },
        users.length === 0
          ? "No users found."
          : users
              .map((u) => `${u.id}  ${u.email}  sub=${u.oidcSub}  roles=${u.roles.join(",")}`)
              .join("\n"),
      );
    },
  },
  {
    command: "worker-client",
    subcommand: "create",
    group: "system",
    usage:
      "worker-client create --tenant-id <uuid> --queues <q1,q2> --mode <live|shadow> [--namespace default] [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const queues = parseCsvList(requireStringFlag(flags, "queues"), "queues");
      const modeRaw = requireStringFlag(flags, "mode");
      if (!isQueueMode(modeRaw)) {
        throw new Error(
          `Flag --mode must be one of ${QUEUE_MODES.join(", ")} (got "${modeRaw}")`,
        );
      }
      const namespace = getStringFlag(flags, "namespace") ?? "default";
      const created = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "worker-client create"),
        (pool) =>
          withRoleTx(pool, "chronograph_system", (c) =>
            createWorkerClient(c, {
              tenantId,
              namespace,
              allowedQueues: queues,
              allowedQueueMode: modeRaw,
            }),
          ),
      );
      emit(
        io,
        asJson,
        created,
        [
          `Created worker client ${created.record.clientId} (mode=${created.record.allowedQueueMode}, queues=${created.record.allowedQueues.join(",")})`,
          `Client secret (save now — shown once): ${created.clientSecret}`,
        ].join("\n"),
      );
    },
  },
  {
    command: "worker-client",
    subcommand: "list",
    group: "system",
    usage: "worker-client list --tenant-id <uuid> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const workerClients = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "worker-client list"),
        (pool) => withRoleTx(pool, "chronograph_system", (c) => listWorkerClients(c, tenantId)),
      );
      emit(
        io,
        asJson,
        { workerClients },
        workerClients.length === 0
          ? "No worker clients found."
          : workerClients
              .map(
                (w) =>
                  `${w.clientId}  mode=${w.allowedQueueMode}  queues=${w.allowedQueues.join(",")}  ${formatCredentialStatus(w)}`,
              )
              .join("\n"),
      );
    },
  },
  {
    command: "worker-client",
    subcommand: "revoke",
    group: "system",
    usage: "worker-client revoke --tenant-id <uuid> --client-id <id> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const clientId = requireStringFlag(flags, "client-id");
      const revoked = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "worker-client revoke"),
        (pool) =>
          withRoleTx(pool, "chronograph_system", (c) => revokeWorkerClient(c, tenantId, clientId)),
      );
      if (!revoked) throw new Error(`Worker client "${clientId}" not found in tenant ${tenantId}`);
      emit(io, asJson, { workerClient: revoked }, `Revoked worker client ${revoked.clientId}.`);
    },
  },
  {
    command: "oauth-client",
    subcommand: "create",
    group: "system",
    usage: "oauth-client create --tenant-id <uuid> --name <name> --roles <r1,r2> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const name = requireStringFlag(flags, "name");
      const roles = parseCsvList(requireStringFlag(flags, "roles"), "roles");
      const created = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "oauth-client create"),
        (pool) =>
          withRoleTx(pool, "chronograph_system", (c) =>
            createOAuthClient(c, { tenantId, name, roles }),
          ),
      );
      emit(
        io,
        asJson,
        created,
        [
          `Created OAuth2 client ${created.record.clientId} (name=${created.record.name}, roles=${created.record.roles.join(",")})`,
          `Client secret (save now — shown once): ${created.clientSecret}`,
        ].join("\n"),
      );
    },
  },
  {
    command: "oauth-client",
    subcommand: "list",
    group: "system",
    usage: "oauth-client list --tenant-id <uuid> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const oauthClients = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "oauth-client list"),
        (pool) => withRoleTx(pool, "chronograph_system", (c) => listOAuthClients(c, tenantId)),
      );
      emit(
        io,
        asJson,
        { oauthClients },
        oauthClients.length === 0
          ? "No OAuth2 clients found."
          : oauthClients
              .map(
                (o) =>
                  `${o.clientId}  name=${o.name}  roles=${o.roles.join(",")}  ${formatCredentialStatus(o)}`,
              )
              .join("\n"),
      );
    },
  },
  {
    command: "oauth-client",
    subcommand: "revoke",
    group: "system",
    usage: "oauth-client revoke --tenant-id <uuid> --client-id <id> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const clientId = requireStringFlag(flags, "client-id");
      const revoked = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "oauth-client revoke"),
        (pool) =>
          withRoleTx(pool, "chronograph_system", (c) => revokeOAuthClient(c, tenantId, clientId)),
      );
      if (!revoked) throw new Error(`OAuth2 client "${clientId}" not found in tenant ${tenantId}`);
      emit(io, asJson, { oauthClient: revoked }, `Revoked OAuth2 client ${revoked.clientId}.`);
    },
  },
  {
    command: "api-key",
    subcommand: "create",
    group: "system",
    usage:
      "api-key create --tenant-id <uuid> --name <name> --roles <r1,r2> [--expires-in-days <n>] [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const name = requireStringFlag(flags, "name");
      const roles = parseCsvList(requireStringFlag(flags, "roles"), "roles");
      const expDaysRaw = getStringFlag(flags, "expires-in-days");
      let expiresAt: Date | null = null;
      if (expDaysRaw !== undefined) {
        const days = Number(expDaysRaw);
        if (!Number.isFinite(days) || days <= 0) {
          throw new Error(
            `Flag --expires-in-days must be a positive number (got "${expDaysRaw}")`,
          );
        }
        expiresAt = new Date(Date.now() + days * 86_400_000);
      }
      const created = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "api-key create"),
        (pool) =>
          withRoleTx(pool, "chronograph_system", (c) =>
            createApiKey(c, { tenantId, name, roles, expiresAt }),
          ),
      );
      emit(
        io,
        asJson,
        created,
        [
          `Created API key ${created.record.id} (prefix=${created.record.keyPrefix}, roles=${created.record.roles.join(",")})`,
          `API key (save now — shown once): ${created.apiKey}`,
        ].join("\n"),
      );
    },
  },
  {
    command: "api-key",
    subcommand: "list",
    group: "system",
    usage: "api-key list --tenant-id <uuid> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const apiKeys = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "api-key list"),
        (pool) => withRoleTx(pool, "chronograph_system", (c) => listApiKeys(c, tenantId)),
      );
      emit(
        io,
        asJson,
        { apiKeys },
        apiKeys.length === 0
          ? "No API keys found."
          : apiKeys
              .map(
                (k) =>
                  `${k.id}  ${k.keyPrefix}  name=${k.name}  roles=${k.roles.join(",")}  ${formatCredentialStatus(k)}`,
              )
              .join("\n"),
      );
    },
  },
  {
    command: "api-key",
    subcommand: "revoke",
    group: "system",
    usage: "api-key revoke --tenant-id <uuid> --id <uuid> [--json]",
    async run({ flags, env, io, asJson }) {
      const tenantId = requireUuidFlag(flags, "tenant-id");
      const id = requireUuidFlag(flags, "id");
      const revoked = await withCliPool(
        requireSystemOrAdminDatabaseUrl(env, "api-key revoke"),
        (pool) => withRoleTx(pool, "chronograph_system", (c) => revokeApiKey(c, tenantId, id)),
      );
      if (!revoked) throw new Error(`API key "${id}" not found in tenant ${tenantId}`);
      emit(
        io,
        asJson,
        { apiKey: revoked },
        `Revoked API key ${revoked.id} (${revoked.keyPrefix}).`,
      );
    },
  },
];

function buildHelpText(): string {
  const sections: Array<[CommandGroup, string]> = [
    ["offline", "Offline commands (no DB required):"],
    ["admin", "Admin-role commands (require DATABASE_URL_ADMIN):"],
    ["system", "System/admin commands (require DATABASE_URL_SYSTEM or DATABASE_URL_ADMIN):"],
  ];
  const lines = [
    "chronograph-admin — Chronograph day-0 bootstrap and tenant management CLI",
    "",
    "Usage:",
    "  chronograph-admin <command> [subcommand] [flags]",
  ];
  for (const [group, heading] of sections) {
    lines.push("", heading);
    for (const entry of CLI_COMMANDS) {
      if (entry.group === group) {
        lines.push(`  ${entry.usage}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

const HELP_TEXT = buildHelpText();

export async function runAdminCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  io: CliIo = { stdout: (m) => console.log(m), stderr: (m) => console.error(m) },
): Promise<number> {
  const wantsJson = argv.some((token) => token === "--json" || token === "--json=true");
  try {
    const { positionals, flags } = parseCliArgs(argv);
    const asJson = flags.json === true;

    if (flags.help === true || positionals.length === 0) {
      io.stdout(HELP_TEXT);
      return 0;
    }

    const [cmd, sub] = positionals;
    const matchingCmds = CLI_COMMANDS.filter((c) => c.command === cmd);
    if (matchingCmds.length === 0) {
      throw new Error(`Unknown command: ${cmd}. Run "chronograph-admin --help" for usage.`);
    }

    const direct = matchingCmds.find((c) => c.subcommand === undefined);
    const entry = direct ?? matchingCmds.find((c) => c.subcommand === sub);
    if (!entry) {
      const expected = matchingCmds
        .map((c) => c.subcommand)
        .filter((s): s is string => s !== undefined)
        .join(", ");
      throw new Error(
        `Unknown ${cmd} subcommand: ${sub ?? "(missing)"}. Expected one of: ${expected}.`,
      );
    }

    await entry.run({ flags, env, io, asJson });
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(wantsJson ? JSON.stringify({ error: message }) : `Error: ${message}`);
    return 1;
  }
}

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  runAdminCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
