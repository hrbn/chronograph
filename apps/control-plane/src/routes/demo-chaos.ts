import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
import type { FastifyInstance } from "fastify";
import type { ControlPlaneConfig } from "../config.js";
import { enforcePrincipal, type PrincipalResolver } from "../plugins/csrf-rbac.js";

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

export function createAwsEcsChaosClient(config: ControlPlaneConfig): EcsChaosClient {
  const client = new ECSClient({
    region: config.AWS_REGION,
    ...(config.AWS_ENDPOINT_URL !== undefined ? { endpoint: config.AWS_ENDPOINT_URL } : {}),
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "test",
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "test",
    },
  });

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
  resolvePrincipal: PrincipalResolver;
  ecsClient?: EcsChaosClient;
}

export function registerDemoChaosRoutes(
  app: FastifyInstance,
  deps: DemoChaosRoutesDeps,
): void {
  const { config, resolvePrincipal } = deps;
  const ecs = deps.ecsClient ?? createAwsEcsChaosClient(config);

  app.get("/v1/demo/workers", async (req, reply) => {
    const principal = await enforcePrincipal(resolvePrincipal, req, reply, [
      "viewer",
      "operator",
      "finance_approver",
      "tenant_admin",
    ]);
    if (!principal) return;

    if (!config.ENABLE_DEMO_CHAOS) {
      return {
        enabled: false,
        cluster: config.ECS_CLUSTER_NAME,
        serviceName: config.ECS_WORKER_SERVICE_NAME,
        workers: [],
      };
    }

    try {
      const workers = await ecs.listWorkerTasks(
        config.ECS_CLUSTER_NAME,
        config.ECS_WORKER_SERVICE_NAME,
      );
      return {
        enabled: true,
        cluster: config.ECS_CLUSTER_NAME,
        serviceName: config.ECS_WORKER_SERVICE_NAME,
        workers,
      };
    } catch (err) {
      return reply.code(502).send({
        error: `Failed to query ECS worker tasks: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post<{ Params: { taskId: string } }>(
    "/v1/demo/workers/:taskId/kill",
    async (req, reply) => {
      const principal = await enforcePrincipal(resolvePrincipal, req, reply, [
        "operator",
        "tenant_admin",
      ]);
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
