BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_waha_events
  ADD COLUMN IF NOT EXISTS "hiddenContactKey" text,
  ADD COLUMN IF NOT EXISTS "hiddenStopAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "hiddenStopApplied" boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS waha_hidden_stop_pending
  ON pharmacy_waha_events ("organizationId", "hiddenContactKey", "hiddenStopAt")
  WHERE "hiddenStopAt" IS NOT NULL AND NOT "hiddenStopApplied";

COMMIT;
