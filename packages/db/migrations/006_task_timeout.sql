-- 006_task_timeout.sql
-- Persists per-activity execution timeout_ms on task_queue so workers enforce execution deadlines
-- independently of lease heartbeat renewals.

ALTER TABLE chronograph.task_queue
  ADD COLUMN IF NOT EXISTS timeout_ms INT NOT NULL DEFAULT 30000 CHECK (timeout_ms > 0);
