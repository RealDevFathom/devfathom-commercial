BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_message_logs ADD COLUMN IF NOT EXISTS "earliestSendAt" timestamptz;
-- Same list as 20261202070006, so a re-run never rejects rows already in a newer status.
ALTER TABLE pharmacy_message_logs DROP CONSTRAINT IF EXISTS pharmacy_message_logs_status_check;
ALTER TABLE pharmacy_message_logs ADD CONSTRAINT pharmacy_message_logs_status_check
  CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'RECEIVED', 'IGNORED', 'DEFERRED', 'CANCELLED_STALE', 'EXPIRED'));
CREATE INDEX IF NOT EXISTS pharmacy_message_logs_waha_deferred
  ON pharmacy_message_logs ("organizationId", kind, "createdAt", id) WHERE status='DEFERRED';

ALTER TABLE pharmacy_waha_attempts
  ADD COLUMN IF NOT EXISTS "deferredLogId" text REFERENCES pharmacy_message_logs(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS "encryptedDeferredPayload" text,
  ADD COLUMN IF NOT EXISTS "deferredLease" uuid,
  ADD COLUMN IF NOT EXISTS "deferredLeaseUntil" timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS waha_deferred_log_key ON pharmacy_waha_attempts ("deferredLogId");

COMMIT;
