BEGIN;

-- Task timestamps are stored as UTC in timestamp-without-time-zone columns.
-- Pin the conversion of statement_timestamp() for both moves and column renames
-- without changing the caller's session or guessing the zone of older rows.
ALTER FUNCTION task_completion_timestamp() SET timezone TO 'UTC';
ALTER FUNCTION column_task_completion_timestamp() SET timezone TO 'UTC';

COMMIT;
