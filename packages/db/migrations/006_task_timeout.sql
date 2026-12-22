-- 006_task_timeout.sql
-- Persists optional per-activity execution timeout_ms on task_queue so workers enforce explicitly
-- configured execution deadlines independently of lease heartbeat renewals, while allowing
-- unconfigured long-running heartbeating activities to remain alive without a forced wall-clock cap.

ALTER TABLE chronograph.task_queue
  ADD COLUMN IF NOT EXISTS timeout_ms INT NULL CHECK (timeout_ms > 0);
