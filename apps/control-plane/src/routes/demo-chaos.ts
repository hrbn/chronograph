import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  StopTaskCommand,
  type ECSClientConfig,
} from "@aws-sdk/client-ecs";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { countActiveLeasesByWorker, withTenantTx } from "@hrbn/chronograph-db";
import type { DemoWorkerInfo, DemoWorkersResponse } from "@hrbn/chronograph-protocol";
import type { ControlPlaneConfig } from "../config.js";
import {
  ALL_READ_ROLES,
  enforcePrincipal,
  OPERATOR_ROLES,
  type PrincipalResolver,
} from "../plugins/csrf-rbac.js";

export interface DemoWorkerTaskInfo {
  taskArn: string;
  taskId: string;
  lastStatus: string;
  startedAt: string | null;
  containerName: string | null;
}

export interface EcsChaosClient {
  listWorkerTasks(cluster: string, serviceName: string): Promise<DemoWorkerTaskInfo[]>;
  stopTask(cluster: string, taskArn: string, reason: string): Promise<void>;
}

function extractTaskId(arn: string): string {
  const parts = arn.split("/");
  return parts[parts.length - 1] ?? arn;
}

export function buildAwsEcsClientConfig(
  config: ControlPlaneConfig,
  env: NodeJS.ProcessEnv = process.env,
): ECSClientConfig {
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  return {
    region: config.AWS_REGION,
    ...(config.AWS_ENDPOINT_URL !== undefined ? { endpoint: config.AWS_ENDPOINT_URL } : {}),
    ...(accessKeyId && secretAccessKey
      ? { credentials: { accessKeyId, secretAccessKey } }
      : {}),
  };
}

export function createAwsEcsChaosClient(config: ControlPlaneConfig): EcsChaosClient {
  const client = new ECSClient(buildAwsEcsClientConfig(config));

  return {
    async listWorkerTasks(cluster, serviceName) {
      const listRes = await client.send(
        new ListTasksCommand({
          cluster,
          serviceName,
          desiredStatus: "RUNNING",
        }),
      );
      const arns = listRes.taskArns ?? [];
      if (arns.length === 0) return [];

      const descRes = await client.send(
        new DescribeTasksCommand({
          cluster,
          tasks: arns,
        }),
      );
      return (descRes.tasks ?? []).map((t) => ({
        taskArn: t.taskArn ?? "",
        taskId: extractTaskId(t.taskArn ?? ""),
        lastStatus: t.lastStatus ?? "UNKNOWN",
        startedAt: t.startedAt ? t.startedAt.toISOString() : null,
        containerName: t.containers?.[0]?.name ?? null,
      }));
    },

    async stopTask(cluster, taskArn, reason) {
      await client.send(
        new StopTaskCommand({
          cluster,
          task: taskArn,
          reason,
        }),
      );
    },
  };
}

export interface DemoChaosRoutesDeps {
  config: ControlPlaneConfig;
  apiPool: pg.Pool;
  resolvePrincipal: PrincipalResolver;
  ecsClient?: EcsChaosClient;
}

export function registerDemoChaosRoutes(
  app: FastifyInstance,
  deps: DemoChaosRoutesDeps,
): void {
  const { config, apiPool, resolvePrincipal } = deps;
  const ecs = deps.ecsClient ?? createAwsEcsChaosClient(config);

  app.get("/v1/demo/workers", async (req, reply) => {
    const principal = await enforcePrincipal(resolvePrincipal, req, reply, ALL_READ_ROLES);
    if (!principal) return;

    if (!config.ENABLE_DEMO_CHAOS) {
      const resp: DemoWorkersResponse = {
        enabled: false,
        cluster: config.ECS_CLUSTER_NAME,
        serviceName: config.ECS_WORKER_SERVICE_NAME,
        workers: [],
      };
      return resp;
    }

    try {
      const [tasks, leaseCounts] = await Promise.all([
        ecs.listWorkerTasks(config.ECS_CLUSTER_NAME, config.ECS_WORKER_SERVICE_NAME),
        withTenantTx(apiPool, principal.tenantId, (c) => countActiveLeasesByWorker(c)),
      ]);
      let totalActiveLeases = 0;
      for (const count of leaseCounts.values()) totalActiveLeases += count;

      const workers: DemoWorkerInfo[] = tasks.map((t) => {
        // Match direct lease_owner IDs containing taskId, or surface tenant active leases cleanly
        let activeLeaseCount = 0;
        for (const [owner, count] of leaseCounts.entries()) {
          if (owner.includes(t.taskId) || (t.containerName && owner.includes(t.containerName))) {
            activeLeaseCount += count;
          }
        }
        if (activeLeaseCount === 0 && tasks.length === 1) {
          activeLeaseCount = totalActiveLeases;
        }
        return {
          taskId: t.taskId,
          taskArn: t.taskArn,
          lastStatus: t.lastStatus,
          startedAt: t.startedAt,
          containerName: t.containerName ?? config.ECS_WORKER_SERVICE_NAME,
          activeLeaseCount,
        };
      });

      const resp: DemoWorkersResponse = {
        enabled: true,
        cluster: config.ECS_CLUSTER_NAME,
        serviceName: config.ECS_WORKER_SERVICE_NAME,
        workers,
      };
      return resp;
    } catch (err) {
      return reply.code(502).send({
        error: `Failed to query ECS worker tasks: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post<{ Params: { taskId: string } }>(
    "/v1/demo/workers/:taskId/kill",
    async (req, reply) => {
      const principal = await enforcePrincipal(resolvePrincipal, req, reply, OPERATOR_ROLES);
      if (!principal) return;

      if (!config.ENABLE_DEMO_CHAOS) {
        return reply.code(403).send({ error: "Demo chaos kill endpoint is disabled (ENABLE_DEMO_CHAOS=false)" });
      }

      const targetId = decodeURIComponent(req.params.taskId);
      const authorizedWorkers = await ecs.listWorkerTasks(
        config.ECS_CLUSTER_NAME,
        config.ECS_WORKER_SERVICE_NAME,
      );

      // Strictly validate :taskId against active tasks belonging to the configured worker ECS service
      const matched = authorizedWorkers.find(
        (w) => w.taskId === targetId || w.taskArn === targetId,
      );
      if (!matched) {
        return reply.code(403).send({
          error: `Task "${targetId}" does not belong to authorized worker ECS service "${config.ECS_WORKER_SERVICE_NAME}"`,
        });
      }

      await ecs.stopTask(
        config.ECS_CLUSTER_NAME,
        matched.taskArn,
        `Chronograph Demo Kill-Worker triggered by ${principal.actorId}`,
      );

      return {
        stopped: true,
        taskArn: matched.taskArn,
        taskId: matched.taskId,
        triggeredAt: new Date().toISOString(),
      };
    },
  );
}
