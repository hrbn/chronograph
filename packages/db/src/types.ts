import type { Generated } from "kysely";
import type {
  ApprovalDecision,
  QueueMode,
  TaskType,
  TimerKind,
  WorkflowRunStatus,
} from "@chronograph/protocol";

export interface TenantsTable {
  id: Generated<string>;
  slug: string;
  webhook_secret: string | null;
  created_at: Generated<Date>;
}

export interface UsersTable {
  id: Generated<string>;
  tenant_id: string;
  oidc_sub: string;
  email: string;
  created_at: Generated<Date>;
}

export interface TenantMembershipsTable {
  user_id: string;
  tenant_id: string;
  role: "viewer" | "operator" | "finance_approver" | "tenant_admin";
}

export interface WorkerClientsTable {
  client_id: string;
  tenant_id: string;
  namespace: string;
  secret_hash: string;
  allowed_queues: string[];
  allowed_queue_mode: QueueMode;
  created_at: Generated<Date>;
}

export interface WebauthnCredentialsTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  sign_count: string; // pg returns BIGINT as string
  backup_eligible: boolean;
  backup_state: boolean;
  transports: unknown;
  created_at: Generated<Date>;
}

export interface WebauthnChallengesTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string;
  approval_id: string | null;
  decision: ApprovalDecision | null;
  nonce: string;
  expected_challenge: string;
  expires_at: Date;
  created_at: Generated<Date>;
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
  is_shadow: boolean;
  mock_overrides_json: unknown;
  continued_from_run_id: string | null;
  continued_to_run_id: string | null;
  last_seq: number;
  has_pending_events: boolean;
  quarantine_diff_json: unknown | null;
  input_json: unknown;
  output_json: unknown | null;
  error_json: unknown | null;
  trace_context: unknown | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  completed_at: Date | null;
}

export interface WorkflowEventsTable {
  run_id: string;
  seq: number;
  tenant_id: string;
  event_type: string;
  command_id: string | null;
  scheduled_seq: number | null;
  worker_build_id: string | null;
  payload_json: unknown;
  trace_context: unknown | null;
  created_at: Generated<Date>;
}

export interface RunForkSegmentsTable {
  run_id: string;
  ordinal: number;
  tenant_id: string;
  source_run_id: string;
  from_seq: number;
  to_seq: number;
}

export interface PendingSignalsTable {
  id: Generated<string>;
  tenant_id: string;
  namespace: string;
  workflow_id: string;
  signal_name: string;
  idempotency_key: string;
  payload_json: unknown;
  trace_context: unknown | null;
  consumed_at: Date | null;
  created_at: Generated<Date>;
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
  cancel_requested: boolean;
  available_at: Date;
  leased_until: Date | null;
  lease_owner: string | null;
  fence_token: string;
  attempt: number;
  max_attempts: number;
  last_error: unknown | null;
  trace_context: unknown | null;
  created_at: Generated<Date>;
}

export interface DeadLetterTasksTable {
  id: Generated<string>;
  original_task_id: string;
  tenant_id: string;
  namespace: string;
  queue_name: string;
  queue_mode: string;
  task_type: string;
  run_id: string;
  scheduled_seq: number | null;
  command_id: string | null;
  activity_name: string | null;
  payload_json: unknown;
  attempt: number;
  max_attempts: number;
  last_error: unknown | null;
  failure_reason: string;
  trace_context: unknown | null;
  failed_at: Generated<Date>;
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
  trace_context: unknown | null;
}

export interface ApprovalRequestsTable {
  id: Generated<string>;
  tenant_id: string;
  run_id: string;
  scheduled_seq: number;
  command_id: string;
  is_shadow: boolean;
  required_role: string;
  require_passkey: boolean;
  payload_json: unknown;
  payload_digest: Buffer;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED";
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  webauthn_receipt: unknown | null;
  expires_at: Date | null;
  trace_context: unknown | null;
  created_at: Generated<Date>;
}

export interface ChronographDatabase {
  "chronograph.tenants": TenantsTable;
  "chronograph.users": UsersTable;
  "chronograph.tenant_memberships": TenantMembershipsTable;
  "chronograph.worker_clients": WorkerClientsTable;
  "chronograph.webauthn_credentials": WebauthnCredentialsTable;
  "chronograph.webauthn_challenges": WebauthnChallengesTable;
  "chronograph.workflow_runs": WorkflowRunsTable;
  "chronograph.workflow_events": WorkflowEventsTable;
  "chronograph.run_fork_segments": RunForkSegmentsTable;
  "chronograph.pending_signals": PendingSignalsTable;
  "chronograph.task_queue": TaskQueueTable;
  "chronograph.dead_letter_tasks": DeadLetterTasksTable;
  "chronograph.timers": TimersTable;
  "chronograph.approval_requests": ApprovalRequestsTable;
}
