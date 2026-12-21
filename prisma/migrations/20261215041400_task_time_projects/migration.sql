BEGIN;
SET LOCAL lock_timeout = '5s';

-- Serialize the historical repair with both REST and router moves and time logs.
LOCK TABLE tasks, time_entries IN SHARE ROW EXCLUSIVE MODE;
SET LOCAL app.is_platform_admin = 'true';

CREATE INDEX IF NOT EXISTS time_entries_org_task_idx
  ON time_entries ("organizationId", "taskId") WHERE "taskId" IS NOT NULL;

CREATE OR REPLACE FUNCTION sync_moved_task_time_entries() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE time_entries e SET "projectId" = b."projectId"
  FROM columns c JOIN boards b ON b.id = c."boardId"
  WHERE c.id = NEW."columnId" AND e."organizationId" = NEW."organizationId"
    AND e."taskId" = NEW.id AND e."projectId" IS DISTINCT FROM b."projectId";
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sync_moved_task_time_entries ON tasks;
CREATE TRIGGER sync_moved_task_time_entries AFTER UPDATE OF "columnId" ON tasks
FOR EACH ROW WHEN (OLD."columnId" IS DISTINCT FROM NEW."columnId")
EXECUTE FUNCTION sync_moved_task_time_entries();

-- A writer that resolved a project before a concurrent move (including an
-- older application instance) must retry rather than insert stale attribution.
CREATE OR REPLACE FUNCTION check_task_time_project() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_column text;
BEGIN
  IF NEW."taskId" IS NOT NULL THEN
    SELECT "columnId" INTO STRICT current_column FROM tasks
    WHERE id = NEW."taskId" AND "organizationId" = NEW."organizationId" FOR SHARE;
    IF NOT EXISTS (
      SELECT FROM columns c JOIN boards b ON b.id = c."boardId"
      WHERE c.id = current_column AND b."projectId" = NEW."projectId"
    ) THEN
      RAISE EXCEPTION 'Time entry project must match its task' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS check_task_time_project ON time_entries;
CREATE TRIGGER check_task_time_project BEFORE INSERT OR UPDATE OF "taskId", "projectId" ON time_entries
FOR EACH ROW EXECUTE FUNCTION check_task_time_project();

UPDATE time_entries e
SET "projectId" = b."projectId"
FROM tasks t JOIN columns c ON c.id = t."columnId"
JOIN boards b ON b.id = c."boardId"
WHERE e."taskId" = t.id AND e."organizationId" = t."organizationId"
  AND e."projectId" IS DISTINCT FROM b."projectId";

COMMIT;
