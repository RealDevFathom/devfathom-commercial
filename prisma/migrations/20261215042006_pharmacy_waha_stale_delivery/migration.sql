BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_message_logs DROP CONSTRAINT IF EXISTS pharmacy_message_logs_status_check;
ALTER TABLE pharmacy_message_logs ADD CONSTRAINT pharmacy_message_logs_status_check
  CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'RECEIVED', 'IGNORED', 'DEFERRED', 'CANCELLED_STALE', 'EXPIRED'));

COMMIT;
