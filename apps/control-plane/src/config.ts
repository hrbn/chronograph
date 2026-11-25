import { z } from "zod";

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default("0.0.0.0"),
  SCHEDULER_METRICS_PORT: z.coerce.number().int().positive().default(9091),
  DATABASE_URL_API: z.string().min(1),
  DATABASE_URL_SYSTEM: z.string().min(1).optional(),
  CHRONOGRAPH_AUTH_MODE: z.enum(["dev", "oidc"]).default("dev"),
  CHRONOGRAPH_DEV_WORKER_TOKEN: z.string().default("dev-worker-token"),
  CHRONOGRAPH_DEV_TENANT_ID: z.string().uuid().optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type ControlPlaneConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControlPlaneConfig {
  return EnvSchema.parse(env);
}

const SchedulerEnvSchema = z.object({
  HOST: z.string().default("0.0.0.0"),
  SCHEDULER_METRICS_PORT: z.coerce.number().int().positive().default(9091),
  DATABASE_URL_SYSTEM: z.string().min(1),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type SchedulerConfig = z.infer<typeof SchedulerEnvSchema>;

export function loadSchedulerConfig(env: NodeJS.ProcessEnv = process.env): SchedulerConfig {
  return SchedulerEnvSchema.parse(env);
}
