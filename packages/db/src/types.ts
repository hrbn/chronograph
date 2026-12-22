import { Kysely, PostgresDialect, type ColumnType, type Generated } from "kysely";
import type pg from "pg";
import type {
  MockOverridesMap,
  QuarantineDiff,
  QueueMode,
  TaskType,
  TimerKind,
  TraceContext,
  WebAuthnReceipt,
  WorkflowEventType,
  WorkflowRunStatus,
} from "@chronograph/protocol";

export interface TenantsTable {
  id: Generated<string>;
  slug: string;
  webhook_secret: string | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface UsersTable {
  id: Generated<string>;
  tenant_id: string;
  oidc_sub: string;
  email: string;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface TenantMembershipsTable {
  user_id: string;
  tenant_id: string;
  role: string;
}

export interface WebAuthnCredentialsTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  sign_count: ColumnType<string, number | string, number | string>;
  backup_eligible: boolean;
  backup_state: boolean;
  transports: string[] | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface WebAuthnChallengesTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  approval_id: string | null;
  decision: "APPROVED" | "REJECTED" | null;
  nonce: string;
  expected_challenge: string;
  expires_at: Date;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface WorkerClientsTable {
  client_id: string;
  tenant_id: string;
  namespace: string;
  secret_hash: string;
  allowed_queues: string[];
  allowed_queue_mode: QueueMode;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface WorkflowRunsTable {
  id: Generated<string>;
  workflow_id: string;
  tenant_id: string;
  namespace: string;
  workflow_name: string;
  queue_name: string;
  idempotency_key: string | null;
  status: WorkflowRunStatus;
  parent_run_id: string | null;
  forked_from_seq: number | null;
  continued_from_run_id: string | null;
  continued_to_run_id: string | null;
  is_shadow: Generated<boolean>;
  mock_overrides_json: ColumnType<MockOverridesMap, MockOverridesMap | string | undefined, MockOverridesMap | string>;
  last_seq: Generated<number>;
  has_pending_events: Generated<boolean>;
  input_json: unknown;
  output_json: unknown | null;
  error_json: unknown | null;
  quarantine_diff_json: QuarantineDiff | null;
  trace_context: TraceContext | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
  updated_at: ColumnType<Date, string | Date | undefined, string | Date>;
  completed_at: Date | null;
}

export interface RunForkSegmentsTable {
  run_id: string;
  ordinal: number;
  tenant_id: string;
  source_run_id: string;
  from_seq: number;
  to_seq: number;
}

export interface WorkflowEventsTable {
  run_id: string;
  seq: number;
  tenant_id: string;
  event_type: WorkflowEventType;
  command_id: string | null;
  scheduled_seq: number | null;
  worker_build_id: string | null;
  payload_json: unknown;
  trace_context: TraceContext | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface TaskQueueTable {
  id: Generated<string>;
  tenant_id: string;
  namespace: string;
  queue_name: string;
  queue_mode: QueueMode;
  task_type: TaskType;
  run_id: string;
  scheduled_seq: number | null;
  command_id: string | null;
  activity_name: string | null;
  payload_json: unknown;
  status: "PENDING" | "LEASED";
  cancel_requested: Generated<boolean>;
  fence_token: Generated<string>;
  lease_owner: string | null;
  leased_until: Date | null;
  available_at: ColumnType<Date, string | Date | undefined, string | Date>;
  attempt: Generated<number>;
  max_attempts: Generated<number>;
  timeout_ms: number | null;
  last_error: unknown | null;
  trace_context: TraceContext | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface DeadLetterTasksTable {
  id: Generated<string>;
  original_task_id: string;
  tenant_id: string;
  namespace: string;
  queue_name: string;
  queue_mode: QueueMode;
  task_type: TaskType;
  run_id: string;
  scheduled_seq: number | null;
  command_id: string | null;
  activity_name: string | null;
  payload_json: unknown;
  attempt: number;
  max_attempts: number;
  last_error: unknown | null;
  failure_reason: string;
  trace_context: TraceContext | null;
  archived_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface TimersTable {
  id: Generated<string>;
  tenant_id: string;
  run_id: string;
  scheduled_seq: number;
  command_id: string;
  kind: TimerKind;
  fire_at: Date;
  fired_at: Date | null;
  canceled_at: Date | null;
  trace_context: TraceContext | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface PendingSignalsTable {
  id: Generated<string>;
  tenant_id: string;
  namespace: string;
  workflow_id: string;
  signal_name: string;
  idempotency_key: string;
  payload_json: unknown;
  trace_context: TraceContext | null;
  consumed_at: Date | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface ApprovalRequestsTable {
  id: Generated<string>;
  tenant_id: string;
  run_id: string;
  scheduled_seq: number;
  command_id: string;
  is_shadow: Generated<boolean>;
  required_role: string;
  require_passkey: boolean;
  payload_json: unknown;
  payload_digest: Buffer;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED";
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  webauthn_receipt: WebAuthnReceipt | null;
  expires_at: Date | null;
  trace_context: TraceContext | null;
  created_at: ColumnType<Date, string | Date | undefined, never>;
}

export interface ChronographDatabase {
  "chronograph.tenants": TenantsTable;
  "chronograph.users": UsersTable;
  "chronograph.tenant_memberships": TenantMembershipsTable;
  "chronograph.webauthn_credentials": WebAuthnCredentialsTable;
  "chronograph.webauthn_challenges": WebAuthnChallengesTable;
  "chronograph.worker_clients": WorkerClientsTable;
  "chronograph.workflow_runs": WorkflowRunsTable;
  "chronograph.run_fork_segments": RunForkSegmentsTable;
  "chronograph.workflow_events": WorkflowEventsTable;
  "chronograph.task_queue": TaskQueueTable;
  "chronograph.dead_letter_tasks": DeadLetterTasksTable;
  "chronograph.timers": TimersTable;
  "chronograph.pending_signals": PendingSignalsTable;
  "chronograph.approval_requests": ApprovalRequestsTable;
}

export type ChronographKyselyDb = Kysely<ChronographDatabase>;

export function createKyselyDb(pool: pg.Pool): ChronographKyselyDb {
  return new Kysely<ChronographDatabase>({
    dialect: new PostgresDialect({ pool }),
  });
}
