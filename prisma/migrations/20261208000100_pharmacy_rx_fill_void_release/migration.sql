BEGIN;
SET LOCAL lock_timeout = '5s';

-- A voided prescription sale gives the prescription quantity back.
--
-- A fill is bound to the sale line that dispensed it, and a fill of a voided sale can be marked
-- reversed once, without deleting the audit row. Fills recorded before this change keep a NULL
-- link: no sale line is guessed for them and they stay valid.
--
-- Only schema objects are changed here. No existing row is read or written, so nothing in this
-- file depends on the row-level security policies of the tables it touches.
ALTER TABLE "pharmacy_prescription_fills"
  ADD COLUMN IF NOT EXISTS "saleLineId" TEXT,
  ADD COLUMN IF NOT EXISTS "reversedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "reversedByUserId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_prescription_fills_organizationId_saleLineId_key"
  ON "pharmacy_prescription_fills"("organizationId", "saleLineId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'pharmacy_prescription_fills_organizationId_saleLineId_fkey'
       AND conrelid = 'pharmacy_prescription_fills'::regclass
  ) THEN
    ALTER TABLE "pharmacy_prescription_fills"
      ADD CONSTRAINT "pharmacy_prescription_fills_organizationId_saleLineId_fkey"
      FOREIGN KEY ("organizationId", "saleLineId")
      REFERENCES "pharmacy_sale_lines"("organizationId", "id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  -- A reversal records who reversed the fill, and only together with the time.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'pharmacy_prescription_fills_reversal_pair_check'
       AND conrelid = 'pharmacy_prescription_fills'::regclass
  ) THEN
    ALTER TABLE "pharmacy_prescription_fills"
      ADD CONSTRAINT "pharmacy_prescription_fills_reversal_pair_check"
      CHECK (("reversedAt" IS NULL) = ("reversedByUserId" IS NULL));
  END IF;
END $$;

-- Fills stay append-only. The single permitted change is a one-time reversal of a fill that is
-- bound to a line of a VOID sale, written in the same transaction that wrote the sale's VOIDED
-- event, by the actor recorded on that event. Every other column must be unchanged. A delete is
-- still refused unless the retention purge authorises it, exactly as before.
CREATE OR REPLACE FUNCTION pharmacy_rx_reject_fill_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pharmacy_retention_purge_authorised(TG_TABLE_NAME, to_jsonb(OLD)) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  IF OLD."reversedAt" IS NULL
     AND NEW."reversedAt" IS NOT NULL
     AND NEW."reversedByUserId" IS NOT NULL
     AND OLD."saleLineId" IS NOT NULL
     AND (to_jsonb(NEW) - 'reversedAt' - 'reversedByUserId') = (to_jsonb(OLD) - 'reversedAt' - 'reversedByUserId')
     AND EXISTS (
       SELECT 1
         FROM "pharmacy_sale_lines" line
         JOIN "pharmacy_sales" sale
           ON sale."organizationId" = line."organizationId" AND sale."id" = line."saleId"
         JOIN "pharmacy_sale_events" ev
           ON ev."organizationId" = sale."organizationId" AND ev."saleId" = sale."id"
        WHERE line."organizationId" = OLD."organizationId"
          AND line."id" = OLD."saleLineId"
          AND sale."status" = 'VOID'
          AND ev."kind" = 'VOIDED'
          AND ev."actorId" = NEW."reversedByUserId"
          AND ev.xmin::text = (pg_current_xact_id()::xid)::text
     ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;

DROP TRIGGER IF EXISTS "pharmacy_prescription_fill_append_only" ON "pharmacy_prescription_fills";
CREATE TRIGGER "pharmacy_prescription_fill_append_only"
  BEFORE UPDATE OR DELETE ON "pharmacy_prescription_fills"
  FOR EACH ROW EXECUTE FUNCTION pharmacy_rx_reject_fill_change();

-- A reversed fill no longer uses up quantity or a repeat. Sequence numbers are audit ordinals:
-- the next one is always the highest ever recorded plus one, over reversed fills too, so a
-- number is never reused.
CREATE OR REPLACE FUNCTION pharmacy_rx_assert_fill_remaining() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed_units integer;
  allowed_events integer;
  used_units bigint;
  used_events bigint;
  next_sequence integer;
BEGIN
  SELECT l."authorizedCanonicalUnits", p."authorizedRepeats" + 1
    INTO allowed_units, allowed_events
    FROM "pharmacy_prescription_lines" l
    JOIN "pharmacy_prescriptions" p ON p."organizationId" = l."organizationId" AND p."id" = l."prescriptionId"
   WHERE l."organizationId" = NEW."organizationId" AND l."id" = NEW."prescriptionLineId"
   FOR UPDATE OF l;
  IF allowed_units IS NULL THEN RAISE EXCEPTION 'prescription line is unavailable' USING ERRCODE = '23514'; END IF;
  SELECT COALESCE(sum("quantityCanonicalUnits") FILTER (WHERE "reversedAt" IS NULL), 0),
         count(*) FILTER (WHERE "reversedAt" IS NULL),
         COALESCE(max("fillSequence"), 0) + 1
    INTO used_units, used_events, next_sequence
    FROM "pharmacy_prescription_fills"
   WHERE "organizationId" = NEW."organizationId" AND "prescriptionLineId" = NEW."prescriptionLineId";
  IF used_units + NEW."quantityCanonicalUnits" > allowed_units THEN RAISE EXCEPTION 'fill exceeds remaining authorized quantity' USING ERRCODE = '23514'; END IF;
  IF used_events + 1 > allowed_events THEN RAISE EXCEPTION 'fill exceeds authorized repeats' USING ERRCODE = '23514'; END IF;
  IF NEW."fillSequence" <> next_sequence THEN RAISE EXCEPTION 'fill sequence must be cumulative and is never reused' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;

COMMIT;
