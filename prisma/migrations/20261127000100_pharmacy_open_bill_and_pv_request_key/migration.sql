BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE pharmacy_sales
    ADD COLUMN IF NOT EXISTS "clientRequestKey" TEXT,
    ADD COLUMN IF NOT EXISTS "clientRequestHash" TEXT;
ALTER TABLE pharmacy_pharmacovigilance_reports
    ADD COLUMN IF NOT EXISTS "clientRequestKey" TEXT,
    ADD COLUMN IF NOT EXISTS "clientRequestHash" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS pharmacy_sales_client_request_key
    ON pharmacy_sales ("organizationId", "branchId", "createdByUserId", "clientRequestKey");
CREATE UNIQUE INDEX IF NOT EXISTS pharmacy_pv_client_request_key
    ON pharmacy_pharmacovigilance_reports ("organizationId", "branchId", "createdByUserId", "clientRequestKey");

COMMIT;
