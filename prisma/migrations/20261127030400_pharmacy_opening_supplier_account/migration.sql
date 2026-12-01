BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_opening_ledger_entries ADD COLUMN IF NOT EXISTS "supplierId" text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='pharmacy_opening_ledger_entries'::regclass AND conname='pharmacy_opening_supplier_fk') THEN
    ALTER TABLE pharmacy_opening_ledger_entries ADD CONSTRAINT pharmacy_opening_supplier_fk
      FOREIGN KEY ("organizationId", "supplierId") REFERENCES pharmacy_suppliers ("organizationId", id)
      ON DELETE RESTRICT ON UPDATE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='pharmacy_opening_ledger_entries'::regclass AND conname='pharmacy_opening_supplier_payable') THEN
    ALTER TABLE pharmacy_opening_ledger_entries ADD CONSTRAINT pharmacy_opening_supplier_payable
      CHECK ("supplierId" IS NULL OR account = 'ACCOUNTS_PAYABLE') NOT VALID;
  END IF;
END $$;
ALTER TABLE pharmacy_opening_ledger_entries VALIDATE CONSTRAINT pharmacy_opening_supplier_fk;
ALTER TABLE pharmacy_opening_ledger_entries VALIDATE CONSTRAINT pharmacy_opening_supplier_payable;
CREATE INDEX IF NOT EXISTS pharmacy_opening_ledger_supplier_idx
  ON pharmacy_opening_ledger_entries ("organizationId", "supplierId", "branchId");
COMMIT;
