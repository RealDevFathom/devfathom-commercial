-- P48 — AI spend limits fail closed.
--
-- 1. "costUsd" kept 8 decimal places, so each attempt's cost was rounded on insert
--    and many small calls summed to less than was billed (N1.4). Prices carry 6
--    decimal places per million tokens, so one attempt's exact cost has at most 12:
--    store it exactly and round only the aggregate.
-- 2. A call now reserves its estimated cost before it reaches the provider and
--    settles to the billed cost afterwards (N1.1). An unsettled row is a reservation;
--    it counts toward the monthly cap like any other row.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ai_provider_usage" ALTER COLUMN "costUsd" TYPE DECIMAL(24,12);

ALTER TABLE "ai_provider_usage" ADD COLUMN IF NOT EXISTS "settled" BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS "ai_provider_usage_unsettled_idx"
    ON "ai_provider_usage" ("provider", "createdAt")
    WHERE NOT "settled";

COMMIT;
