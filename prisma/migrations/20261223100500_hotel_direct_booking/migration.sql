BEGIN;
SET LOCAL lock_timeout = '5s';

-- Existing properties and all rate plans remain private until published.
ALTER TABLE hotel_properties ADD COLUMN IF NOT EXISTS "bookingPublishedById" TEXT,
  ADD COLUMN IF NOT EXISTS "bookingRatePlanIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE hotel_reservations ADD COLUMN IF NOT EXISTS "guestTokenHash" TEXT,
  ADD COLUMN IF NOT EXISTS "guestTokenExpiresAt" TIMESTAMP(3);
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_reservations'::regclass
      AND conname = 'hotel_guest_token_pair'
  ) THEN
    ALTER TABLE hotel_reservations ADD CONSTRAINT hotel_guest_token_pair CHECK (
        ("guestTokenHash" IS NULL AND "guestTokenExpiresAt" IS NULL) OR
        ("guestTokenHash" IS NOT NULL AND "guestTokenHash" ~ '^[0-9a-f]{64}$' AND "guestTokenExpiresAt" IS NOT NULL)
      );
  END IF;
END $constraints$;
CREATE UNIQUE INDEX IF NOT EXISTS hotel_reservations_guest_token_key ON hotel_reservations ("guestTokenHash");

COMMIT;
