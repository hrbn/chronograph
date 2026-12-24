import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import {
  createApiKey,
  createOAuthClient,
  createWorkerClient,
  listApiKeys,
  listOAuthClients,
  listTenantUsers,
  listWorkerClients,
  revokeApiKey,
  revokeOAuthClient,
  revokeWorkerClient,
  upsertTenantUser,
  withTenantTx,
} from "@hrbn/chronograph-db";
import {
  AdminValidationError,
  isUuid,
  QUEUE_MODES,
  TENANT_ROLES,
} from "@hrbn/chronograph-protocol";
import {
  enforcePrincipal,
  TENANT_ADMIN_ROLES,
  type PrincipalResolver,
} from "../plugins/csrf-rbac.js";

const CreateApiKeyBodySchema = z.object({
  name: z.string().trim().min(1).max(128),
  roles: z.array(z.enum(TENANT_ROLES)).min(1),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

const CreateOAuthClientBodySchema = z.object({
  name: z.string().trim().min(1).max(128),
  roles: z.array(z.enum(TENANT_ROLES)).min(1),
});

const CreateWorkerClientBodySchema = z.object({
  namespace: z.string().trim().min(1).max(128).default("default"),
  allowedQueues: z.array(z.string().trim().min(1).max(128)).min(1),
  allowedQueueMode: z.enum(QUEUE_MODES),
});

const UpsertUserBodySchema = z.object({
  oidcSub: z.string().trim().min(1).max(255),
  email: z.string().trim().email().max(255),
  roles: z.array(z.enum(TENANT_ROLES)).min(1),
});

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
}

export interface AdminRoutesDeps {
  apiPool: pg.Pool;
  resolvePrincipal: PrincipalResolver;
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): void {
  const requireTenantAdmin = (
    req: Parameters<typeof enforcePrincipal>[1],
    reply: Parameters<typeof enforcePrincipal>[2],
  ) => enforcePrincipal(deps.resolvePrincipal, req, reply, TENANT_ADMIN_ROLES);

  // --- API Keys ---
  app.get("/v1/admin/api-keys", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const apiKeys = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      listApiKeys(c, principal.tenantId),
    );
    return { apiKeys };
  });

  app.post("/v1/admin/api-keys", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const parsed = CreateApiKeyBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid API key request", issues: parsed.error.issues });
    }
    let normalizedExpiresAt: string | null = null;
    if (parsed.data.expiresAt !== undefined && parsed.data.expiresAt !== null) {
      const parsedMs = Date.parse(parsed.data.expiresAt);
      if (parsedMs <= Date.now()) {
        return reply.code(400).send({ error: "expiresAt must be in the future" });
      }
      normalizedExpiresAt = new Date(parsedMs).toISOString();
    }

    try {
      const created = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        createApiKey(c, {
          tenantId: principal.tenantId,
          name: parsed.data.name,
          roles: parsed.data.roles,
          expiresAt: normalizedExpiresAt,
        }),
      );
      return reply.code(201).send({
        secret: created.apiKey,
        apiKey: created.record,
      });
    } catch (err) {
      if (err instanceof AdminValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>("/v1/admin/api-keys/:id", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    if (!isUuid(req.params.id)) {
      return reply.code(400).send({ error: "Invalid API key ID format" });
    }
    const revoked = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      revokeApiKey(c, principal.tenantId, req.params.id),
    );
    if (!revoked) {
      return reply.code(404).send({ error: "API key not found" });
    }
    return { apiKey: revoked };
  });

  // --- OAuth2 Clients ---
  app.get("/v1/admin/oauth-clients", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const oauthClients = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      listOAuthClients(c, principal.tenantId),
    );
    return { oauthClients };
  });

  app.post("/v1/admin/oauth-clients", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const parsed = CreateOAuthClientBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid OAuth2 client request", issues: parsed.error.issues });
    }
    try {
      const created = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        createOAuthClient(c, {
          tenantId: principal.tenantId,
          name: parsed.data.name,
          roles: parsed.data.roles,
        }),
      );
      return reply.code(201).send({
        clientSecret: created.clientSecret,
        oauthClient: created.record,
      });
    } catch (err) {
      if (err instanceof AdminValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      if (isPgUniqueViolation(err)) {
        return reply.code(409).send({ error: "OAuth2 client ID conflict" });
      }
      throw err;
    }
  });

  app.delete<{ Params: { clientId: string } }>(
    "/v1/admin/oauth-clients/:clientId",
    async (req, reply) => {
      const principal = await requireTenantAdmin(req, reply);
      if (!principal) return;
      const clientId = req.params.clientId.trim();
      if (!clientId) {
        return reply.code(400).send({ error: "Invalid OAuth2 client ID" });
      }
      const revoked = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        revokeOAuthClient(c, principal.tenantId, clientId),
      );
      if (!revoked) {
        return reply.code(404).send({ error: "OAuth2 client not found" });
      }
      return { oauthClient: revoked };
    },
  );

  // --- Worker Clients ---
  app.get("/v1/admin/worker-clients", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const workerClients = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      listWorkerClients(c, principal.tenantId),
    );
    return { workerClients };
  });

  app.post("/v1/admin/worker-clients", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const parsed = CreateWorkerClientBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid worker client request", issues: parsed.error.issues });
    }
    try {
      const created = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        createWorkerClient(c, {
          tenantId: principal.tenantId,
          namespace: parsed.data.namespace,
          allowedQueues: parsed.data.allowedQueues,
          allowedQueueMode: parsed.data.allowedQueueMode,
        }),
      );
      return reply.code(201).send({
        clientSecret: created.clientSecret,
        workerClient: created.record,
      });
    } catch (err) {
      if (err instanceof AdminValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      if (isPgUniqueViolation(err)) {
        return reply.code(409).send({ error: "Worker client ID conflict" });
      }
      throw err;
    }
  });

  app.delete<{ Params: { clientId: string } }>(
    "/v1/admin/worker-clients/:clientId",
    async (req, reply) => {
      const principal = await requireTenantAdmin(req, reply);
      if (!principal) return;
      const clientId = req.params.clientId.trim();
      if (!clientId) {
        return reply.code(400).send({ error: "Invalid worker client ID" });
      }
      const revoked = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        revokeWorkerClient(c, principal.tenantId, clientId),
      );
      if (!revoked) {
        return reply.code(404).send({ error: "Worker client not found" });
      }
      return { workerClient: revoked };
    },
  );

  // --- Users & RBAC Memberships ---
  app.get("/v1/admin/users", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const users = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
      listTenantUsers(c, principal.tenantId),
    );
    return { users };
  });

  app.post("/v1/admin/users", async (req, reply) => {
    const principal = await requireTenantAdmin(req, reply);
    if (!principal) return;
    const parsed = UpsertUserBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid user upsert request", issues: parsed.error.issues });
    }
    try {
      const user = await withTenantTx(deps.apiPool, principal.tenantId, (c) =>
        upsertTenantUser(c, {
          tenantId: principal.tenantId,
          oidcSub: parsed.data.oidcSub,
          email: parsed.data.email,
          roles: parsed.data.roles,
          replaceRoles: true,
        }),
      );
      return { user };
    } catch (err) {
      if (err instanceof AdminValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      if (isPgUniqueViolation(err)) {
        return reply
          .code(409)
          .send({ error: "OIDC subject is already associated with another tenant" });
      }
      throw err;
    }
  });
}
