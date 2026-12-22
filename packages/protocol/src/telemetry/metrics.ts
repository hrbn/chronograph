import { Counter, Gauge, Histogram, Registry } from "prom-client";

export const ALLOWED_METRIC_LABELS = new Set([
  "queue_name",
  "workflow_name",
  "task_type",
  "status",
  "error_class",
  "phase",
] as const);

function assertAllowedLabels<T extends readonly string[]>(labels: T): T {
  for (const label of labels) {
    if (!ALLOWED_METRIC_LABELS.has(label as never)) {
      throw new Error(`Disallowed high-cardinality Prometheus label: "${label}"`);
    }
  }
  return labels;
}

export interface ChronographMetrics {
  registry: Registry;
  transitionsTotal: Counter<"workflow_name" | "status">;
  leaseReclaimsTotal: Counter<"queue_name">;
  fenceRejectionsTotal: Counter<"task_type">;
  deadLetterTasksTotal: Counter<"queue_name" | "task_type" | "error_class">;
  nondeterminismQuarantinesTotal: Counter<"workflow_name">;
  authFailuresTotal: Counter<"status" | "error_class">;
  scheduleToStartSeconds: Histogram<"queue_name" | "task_type">;
  replayDurationSeconds: Histogram<"phase">;
  historyEventsCount: Histogram<"workflow_name">;
  timerFireLagSeconds: Histogram<never>;
  dbPoolWaitSeconds: Histogram<never>;
  workerDrainDurationSeconds: Histogram<never>;
  taskQueueDepth: Gauge<"queue_name" | "status">;
  schedulerLastTickTimestampSeconds: Gauge<never>;
  redisDegraded: Gauge<never>;
  taskQueueDeadTuples: Gauge<never>;
}

export function createChronographMetrics(registry = new Registry()): ChronographMetrics {
  return {
    registry,
    transitionsTotal: new Counter({
      name: "chronograph_transitions_total",
      help: "Total workflow state transitions by workflow name and status.",
      labelNames: assertAllowedLabels(["workflow_name", "status"] as const),
      registers: [registry],
    }),
    leaseReclaimsTotal: new Counter({
      name: "chronograph_lease_reclaims_total",
      help: "Total expired task leases reclaimed by the scheduler reaper.",
      labelNames: assertAllowedLabels(["queue_name"] as const),
      registers: [registry],
    }),
    fenceRejectionsTotal: new Counter({
      name: "chronograph_fence_rejections_total",
      help: "Total zombie-worker commits or heartbeats rejected due to stale fence_token.",
      labelNames: assertAllowedLabels(["task_type"] as const),
      registers: [registry],
    }),
    deadLetterTasksTotal: new Counter({
      name: "chronograph_dead_letter_tasks_total",
      help: "Total tasks moved to dead_letter_tasks.",
      labelNames: assertAllowedLabels(["queue_name", "task_type", "error_class"] as const),
      registers: [registry],
    }),
    nondeterminismQuarantinesTotal: new Counter({
      name: "chronograph_nondeterminism_quarantines_total",
      help: "Total workflow runs quarantined for replay divergence.",
      labelNames: assertAllowedLabels(["workflow_name"] as const),
      registers: [registry],
    }),
    authFailuresTotal: new Counter({
      name: "chronograph_auth_failures_total",
      help: "Total authentication and authorization failures.",
      labelNames: assertAllowedLabels(["status", "error_class"] as const),
      registers: [registry],
    }),
    scheduleToStartSeconds: new Histogram({
      name: "chronograph_schedule_to_start_seconds",
      help: "Task queue wait latency from available_at to claim.",
      labelNames: assertAllowedLabels(["queue_name", "task_type"] as const),
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [registry],
    }),
    replayDurationSeconds: new Histogram({
      name: "chronograph_replay_duration_seconds",
      help: "Workflow turn replay duration split by db_fetch and js_replay phases.",
      labelNames: assertAllowedLabels(["phase"] as const),
      buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2],
      registers: [registry],
    }),
    historyEventsCount: new Histogram({
      name: "chronograph_history_events_count",
      help: "Event history length observed on workflow turns.",
      labelNames: assertAllowedLabels(["workflow_name"] as const),
      buckets: [10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
      registers: [registry],
    }),
    timerFireLagSeconds: new Histogram({
      name: "chronograph_timer_fire_lag_seconds",
      help: "Lag between timer fire_at and actual fired_at.",
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30],
      registers: [registry],
    }),
    dbPoolWaitSeconds: new Histogram({
      name: "chronograph_db_pool_wait_seconds",
      help: "PostgreSQL connection pool acquisition latency.",
      buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 5],
      registers: [registry],
    }),
    workerDrainDurationSeconds: new Histogram({
      name: "chronograph_worker_drain_duration_seconds",
      help: "Graceful SIGTERM worker drain duration.",
      buckets: [0.1, 0.5, 1, 2, 5, 10, 20, 30, 35],
      registers: [registry],
    }),
    taskQueueDepth: new Gauge({
      name: "chronograph_task_queue_depth",
      help: "Current active task_queue rows by queue_name and status.",
      labelNames: assertAllowedLabels(["queue_name", "status"] as const),
      registers: [registry],
    }),
    schedulerLastTickTimestampSeconds: new Gauge({
      name: "chronograph_scheduler_last_tick_timestamp_seconds",
      help: "Unix timestamp of the last completed scheduler sweep tick.",
      registers: [registry],
    }),
    redisDegraded: new Gauge({
      name: "chronograph_redis_degraded",
      help: "1 when Redis ephemeral coordination is unavailable and fallback is active, else 0.",
      registers: [registry],
    }),
    taskQueueDeadTuples: new Gauge({
      name: "chronograph_task_queue_dead_tuples",
      help: "n_dead_tup on chronograph.task_queue sampled from pg_stat_user_tables.",
      registers: [registry],
    }),
  };
}
