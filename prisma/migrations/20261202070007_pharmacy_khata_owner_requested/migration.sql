BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_message_logs ADD COLUMN IF NOT EXISTS "ownerRequestedKhata" boolean NOT NULL DEFAULT false;

COMMIT;
