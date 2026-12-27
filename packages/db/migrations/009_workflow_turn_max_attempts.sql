-- 009_workflow_turn_max_attempts.sql
-- Raises the task_queue.max_attempts default from 3 to 10. Every ACTIVITY insert sets
-- max_attempts from the activity's retry policy, so the default only reaches WORKFLOW_TURN rows.
-- A turn has no retry policy, and its attempts usually end because its worker crashed (a worker
-- killed with SIGKILL can even be handed tasks after the kill). The SIGKILL chaos suite saw
-- turns expire twice, so 3 attempts failed runs whose workflow code never failed. 10 attempts
-- still fail a turn that fails the same way on every worker within minutes (see ADR 002,
-- decision 4).

ALTER TABLE chronograph.task_queue ALTER COLUMN max_attempts SET DEFAULT 10;

UPDATE chronograph.task_queue
SET max_attempts = 10
WHERE task_type = 'WORKFLOW_TURN'
  AND max_attempts = 3;
