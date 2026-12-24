import type pg from "pg";
import type { ApprovalDecision, TraceContext, WebAuthnReceipt, WorkflowRunStatus } from "@hrbn/chronograph-protocol";
import { appendWorkflowEvent } from "./events.js";
import {
  enqueueCoalescedWorkflowTurn,
  isRunnableStatus,
  toQueueMode,
  toTurnRunRef,
  type WakeupHint,
} from "./run-lifecycle.js";

export interface ApprovalRequestRecord {
  id: string;
  tenantId: string;
  runId: string;
  scheduledSeq: number;
  commandId: string;
  isShadow: boolean;
  requiredRole: string;
  requirePasskey: boolean;
  payload: unknown;
  payloadDigestHex: string;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED";
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  webauthnReceipt: WebAuthnReceipt | null;
  expiresAt: string | null;
  createdAt: string;
}

interface ApprovalRow {
  id: string;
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
  webauthn_receipt: WebAuthnReceipt | null;
  expires_at: Date | null;
  created_at: Date;
}

function mapApprovalRow(r: ApprovalRow): ApprovalRequestRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    runId: r.run_id,
    scheduledSeq: r.scheduled_seq,
    commandId: r.command_id,
    isShadow: r.is_shadow,
    requiredRole: r.required_role,
    requirePasskey: r.require_passkey,
    payload: r.payload_json,
    payloadDigestHex: r.payload_digest.toString("hex"),
    status: r.status,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at ? r.decided_at.toISOString() : null,
    decisionReason: r.decision_reason,
    webauthnReceipt: r.webauthn_receipt,
    expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
  };
}

export async function listApprovals(
  client: pg.PoolClient,
  opts: { status?: string; includeShadow?: boolean; limit?: number } = {},
): Promise<ApprovalRequestRecord[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (!opts.includeShadow) {
    conditions.push("is_shadow = false");
  }
  if (opts.status) {
    params.push(opts.status);
    conditions.push(`status = $${params.length}`);
  }
  params.push(opts.limit ?? 50);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const res = await client.query<ApprovalRow>(
    `SELECT id, tenant_id, run_id, scheduled_seq, command_id, is_shadow,
            required_role, require_passkey, payload_json, payload_digest, status,
            decided_by, decided_at, decision_reason, webauthn_receipt, expires_at, created_at
     FROM chronograph.approval_requests
     ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows.map(mapApprovalRow);
}

export async function getApprovalById(
  client: pg.PoolClient,
  approvalId: string,
): Promise<ApprovalRequestRecord | null> {
  const res = await client.query<ApprovalRow>(
    `SELECT id, tenant_id, run_id, scheduled_seq, command_id, is_shadow,
            required_role, require_passkey, payload_json, payload_digest, status,
            decided_by, decided_at, decision_reason, webauthn_receipt, expires_at, created_at
     FROM chronograph.approval_requests
     WHERE id = $1`,
    [approvalId],
  );
  return res.rows[0] ? mapApprovalRow(res.rows[0]) : null;
}

export async function createWebAuthnChallenge(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    userId: string;
    approvalId?: string | null;
    decision?: ApprovalDecision | null;
    nonce: string;
    expectedChallenge: string;
    ttlSeconds?: number;
  },
): Promise<{ id: string; expiresAt: string }> {
  const ttl = opts.ttlSeconds ?? 120;
  const res = await client.query<{ id: string; expires_at: Date }>(
    `INSERT INTO chronograph.webauthn_challenges (
       tenant_id, user_id, approval_id, decision, nonce, expected_challenge, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, now() + ($7 || ' seconds')::interval)
     RETURNING id, expires_at`,
    [
      opts.tenantId,
      opts.userId,
      opts.approvalId ?? null,
      opts.decision ?? null,
      opts.nonce,
      opts.expectedChallenge,
      String(ttl),
    ],
  );
  return { id: res.rows[0]!.id, expiresAt: res.rows[0]!.expires_at.toISOString() };
}

export async function consumeWebAuthnChallenge(
  client: pg.PoolClient,
  opts: { challengeId: string; userId: string },
): Promise<{
  id: string;
  approvalId: string | null;
  decision: ApprovalDecision | null;
  nonce: string;
  expectedChallenge: string;
} | null> {
  const res = await client.query<{
    id: string;
    approval_id: string | null;
    decision: ApprovalDecision | null;
    nonce: string;
    expected_challenge: string;
  }>(
    `DELETE FROM chronograph.webauthn_challenges
     WHERE id = $1
       AND user_id = $2
       AND expires_at > now()
     RETURNING id, approval_id, decision, nonce, expected_challenge`,
    [opts.challengeId, opts.userId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    approvalId: row.approval_id,
    decision: row.decision,
    nonce: row.nonce,
    expectedChallenge: row.expected_challenge,
  };
}

/**
 * Decides a pending approval in strict global lock order:
 * 1. workflow_runs -> 2. approval_requests -> 3. timers -> 5. task_queue -> 6. workflow_events.
 */
export async function resolveApprovalDecision(
  client: pg.PoolClient,
  opts: {
    approvalId: string;
    actorId: string;
    decision: ApprovalDecision;
    reason?: string | null;
    receipt?: WebAuthnReceipt | null;
    credentialUpdate?: { credentialRowId: string; expectedSignCount: number; newSignCount: number };
    traceContext?: TraceContext | null;
  },
): Promise<{ ok: boolean; conflict?: "NOT_PENDING" | "SIGN_COUNT_CONFLICT"; wakeups: WakeupHint[] }> {
  const meta = await client.query<{ run_id: string }>(
    "SELECT run_id FROM chronograph.approval_requests WHERE id = $1",
    [opts.approvalId],
  );
  const runId = meta.rows[0]?.run_id;
  if (!runId) return { ok: false, conflict: "NOT_PENDING", wakeups: [] };

  // 1. Lock workflow_runs first
  const runRes = await client.query<{
    id: string;
    tenant_id: string;
    namespace: string;
    queue_name: string;
    is_shadow: boolean;
    status: WorkflowRunStatus;
    last_seq: number;
  }>(
    `SELECT id, tenant_id, namespace, queue_name, is_shadow, status, last_seq
     FROM chronograph.workflow_runs
     WHERE id = $1
     FOR UPDATE`,
    [runId],
  );
  const run = runRes.rows[0];
  if (!run || !isRunnableStatus(run.status)) {
    return { ok: false, conflict: "NOT_PENDING", wakeups: [] };
  }

  // 2. Lock & transition approval_requests inside a SAVEPOINT so any credential sign_count
  // conflict rolls back the approval status atomically rather than committing partial state.
  await client.query("SAVEPOINT sp_approval_resolve");
  const updRes = await client.query<{ scheduled_seq: number; command_id: string }>(
    `UPDATE chronograph.approval_requests
     SET status = $2,
         decided_by = $3,
         decided_at = now(),
         decision_reason = $4,
         webauthn_receipt = $5::jsonb
     WHERE id = $1
       AND status = 'PENDING'
       AND (expires_at IS NULL OR expires_at > now())
     RETURNING scheduled_seq, command_id`,
    [
      opts.approvalId,
      opts.decision,
      opts.actorId,
      opts.reason ?? null,
      opts.receipt ? JSON.stringify(opts.receipt) : null,
    ],
  );
  const approval = updRes.rows[0];
  if (!approval) {
    await client.query("ROLLBACK TO SAVEPOINT sp_approval_resolve");
    await client.query("RELEASE SAVEPOINT sp_approval_resolve");
    return { ok: false, conflict: "NOT_PENDING", wakeups: [] };
  }

  if (opts.credentialUpdate) {
    const credUpd = await client.query(
      `UPDATE chronograph.webauthn_credentials
       SET sign_count = $3
       WHERE id = $1 AND sign_count = $2`,
      [
        opts.credentialUpdate.credentialRowId,
        String(opts.credentialUpdate.expectedSignCount),
        String(opts.credentialUpdate.newSignCount),
      ],
    );
    if (credUpd.rowCount === 0) {
      await client.query("ROLLBACK TO SAVEPOINT sp_approval_resolve");
      await client.query("RELEASE SAVEPOINT sp_approval_resolve");
      return { ok: false, conflict: "SIGN_COUNT_CONFLICT", wakeups: [] };
    }
  }
  await client.query("RELEASE SAVEPOINT sp_approval_resolve");

  // 3. Cancel paired expiry timer
  await client.query(
    `UPDATE chronograph.timers
     SET canceled_at = now()
     WHERE run_id = $1 AND scheduled_seq = $2 AND fired_at IS NULL AND canceled_at IS NULL`,
    [run.id, approval.scheduled_seq],
  );

  // 5. Enqueue coalesced WORKFLOW_TURN BEFORE appending #6 workflow_events
  const wakeups: WakeupHint[] = [];
  const { enqueued } = await enqueueCoalescedWorkflowTurn(
    client,
    toTurnRunRef(run, opts.traceContext ?? null),
  );
  if (enqueued) {
    wakeups.push({
      tenantId: run.tenant_id,
      queueName: run.queue_name,
      queueMode: toQueueMode(run.is_shadow),
      taskType: "WORKFLOW_TURN",
      runId: run.id,
    });
  }

  // 6. Append APPROVAL_RESOLVED + advance last_seq
  const nextSeq = run.last_seq + 1;
  await appendWorkflowEvent(client, {
    runId: run.id,
    seq: nextSeq,
    tenantId: run.tenant_id,
    eventType: "APPROVAL_RESOLVED",
    commandId: approval.command_id,
    scheduledSeq: approval.scheduled_seq,
    payload: {
      approvalId: opts.approvalId,
      approvalKey: approval.command_id,
      decision: opts.decision,
      actorId: opts.actorId,
      reason: opts.reason ?? null,
      receipt: opts.receipt ?? null,
    },
    traceContext: opts.traceContext ?? null,
  });

  await client.query("UPDATE chronograph.workflow_runs SET last_seq = $2 WHERE id = $1", [
    run.id,
    nextSeq,
  ]);

  return { ok: true, wakeups };
}
