BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TYPE "PharmacyBookkeepingStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';
CREATE OR REPLACE FUNCTION pharmacy_keep_cancelled_outflow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status::text = 'CANCELLED' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW."journalEntryId" IS DISTINCT FROM OLD."journalEntryId") THEN
    RAISE EXCEPTION 'A cancelled payment cannot be posted' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER pharmacy_keep_cancelled_outflow BEFORE UPDATE OF status, "journalEntryId" ON pharmacy_bookkeeping_transactions
FOR EACH ROW EXECUTE FUNCTION pharmacy_keep_cancelled_outflow();
COMMIT;
