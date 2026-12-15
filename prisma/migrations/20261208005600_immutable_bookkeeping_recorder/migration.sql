BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION pharmacy_keep_bookkeeping_recorder() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."createdByUserId" IS DISTINCT FROM OLD."createdByUserId" THEN
    RAISE EXCEPTION 'The bookkeeping recorder is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER pharmacy_keep_bookkeeping_recorder BEFORE UPDATE OF "createdByUserId" ON pharmacy_bookkeeping_transactions
FOR EACH ROW EXECUTE FUNCTION pharmacy_keep_bookkeeping_recorder();
COMMIT;
