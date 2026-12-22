BEGIN;
SET LOCAL lock_timeout = '5s';

-- Older write-offs have no incident link. Leave their decisions on hold.
ALTER TABLE pharmacy_warehouse_quality_incidents
  ADD COLUMN IF NOT EXISTS "disposedUnits" integer NOT NULL DEFAULT 0;

DO $constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'pharmacy_warehouse_quality_incidents'::regclass
      AND conname = 'pharmacy_wh_disposed_units'
  ) THEN
    ALTER TABLE pharmacy_warehouse_quality_incidents
      ADD CONSTRAINT pharmacy_wh_disposed_units CHECK (
        "disposedUnits" BETWEEN 0 AND CASE
          WHEN status <> 'DISPOSE' THEN 0
          WHEN "sourceKey" LIKE 'damage:%' THEN "quantityUnits"
          ELSE "quarantineUnits"
        END
      );
  END IF;
END $constraint$;
COMMIT;
