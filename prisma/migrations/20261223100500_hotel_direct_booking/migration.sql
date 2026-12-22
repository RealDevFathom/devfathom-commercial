-- Existing properties and all rate plans remain private until published.
ALTER TABLE hotel_properties ADD COLUMN "bookingPublishedById" TEXT,
  ADD COLUMN "bookingRatePlanIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE hotel_reservations ADD COLUMN "guestTokenHash" TEXT,
  ADD COLUMN "guestTokenExpiresAt" TIMESTAMP(3),
  ADD CONSTRAINT hotel_guest_token_pair CHECK (
    ("guestTokenHash" IS NULL AND "guestTokenExpiresAt" IS NULL) OR
    ("guestTokenHash" IS NOT NULL AND "guestTokenHash" ~ '^[0-9a-f]{64}$' AND "guestTokenExpiresAt" IS NOT NULL)
  );
CREATE UNIQUE INDEX hotel_reservations_guest_token_key ON hotel_reservations ("guestTokenHash");
