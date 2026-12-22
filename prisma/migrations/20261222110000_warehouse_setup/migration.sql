BEGIN;
SET LOCAL lock_timeout = '5s';

-- Prisma's empty shadow database may have no ledger. An earlier Warehouse
-- deployment, even an incomplete one, needs a separate migration plan.
-- Cover both the original November scripts and the private December 17 set.
DO $history$
BEGIN
  IF pg_catalog.to_regclass('public._prisma_migrations') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public."_prisma_migrations"
      WHERE migration_name IN (
        '20261126090000_warehouse_setup',
        '20261126090100_warehouse_outbound',
        '20261126090200_warehouse_inbound',
        '20261126090300_warehouse_quality',
        '20261126090500_warehouse_superseded_transfer',
        '20261217110000_warehouse_setup',
        '20261217110001_warehouse_outbound',
        '20261217110002_warehouse_inbound',
        '20261217110003_warehouse_quality',
        '20261217110004_warehouse_superseded_transfer',
        '20261217110005_warehouse_disposed_units'
      )
    ) THEN
      RAISE EXCEPTION 'Previous Warehouse migration history detected'
        USING ERRCODE = '55000';
    END IF;
  END IF;
END $history$;

ALTER TABLE pharmacy_branches
  ADD COLUMN IF NOT EXISTS "warehouseEnabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "warehouseMinimumShelfLifeDays" integer NOT NULL DEFAULT 0
    CHECK ("warehouseMinimumShelfLifeDays" >= 0);
ALTER TABLE pharmacy_stock_locations
  ADD COLUMN IF NOT EXISTS "warehouseStaging" boolean NOT NULL DEFAULT false;

DO $request_status$
BEGIN
  IF pg_catalog.to_regtype('"PharmacyWarehouseRequestStatus"') IS NULL THEN
    CREATE TYPE "PharmacyWarehouseRequestStatus" AS ENUM
      ('REQUESTED', 'ALLOCATED', 'DIRECT_PURCHASE', 'REQUISITIONED', 'CANCELLED');
  END IF;
END $request_status$;

CREATE TABLE IF NOT EXISTS pharmacy_warehouse_requests (
  id text PRIMARY KEY,
  "organizationId" text NOT NULL DEFAULT current_setting('app.current_organization_id', true),
  "warehouseBranchId" text NOT NULL,
  "branchId" text NOT NULL,
  "destinationStockLocationId" text NOT NULL,
  "medicineId" text NOT NULL,
  "requestedUnits" integer NOT NULL CHECK ("requestedUnits" > 0),
  status "PharmacyWarehouseRequestStatus" NOT NULL,
  "requestedById" text NOT NULL,
  "signalId" text,
  "idempotencyKey" text NOT NULL,
  "orderId" text,
  "requisitionId" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ph_wh_request_retry_key UNIQUE ("organizationId","branchId","idempotencyKey"),
  CONSTRAINT ph_wh_request_signal_key UNIQUE ("organizationId","signalId"),
  CHECK ("warehouseBranchId" <> "branchId"),
  FOREIGN KEY ("organizationId","warehouseBranchId") REFERENCES pharmacy_branches ("organizationId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("organizationId","branchId") REFERENCES pharmacy_branches ("organizationId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("organizationId","medicineId") REFERENCES pharmacy_medicines ("organizationId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("organizationId","branchId","destinationStockLocationId") REFERENCES pharmacy_stock_locations ("organizationId","branchId",id),
  FOREIGN KEY ("organizationId","requisitionId") REFERENCES pharmacy_requisitions ("organizationId",id),
  FOREIGN KEY ("organizationId","branchId","signalId") REFERENCES pharmacy_stock_signals ("organizationId","branchId",id)
);
CREATE INDEX IF NOT EXISTS ph_wh_request_source_idx ON pharmacy_warehouse_requests ("organizationId","warehouseBranchId",status);
CREATE INDEX IF NOT EXISTS ph_wh_request_dest_idx ON pharmacy_warehouse_requests ("organizationId","branchId","createdAt");

ALTER TABLE pharmacy_warehouse_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_warehouse_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON pharmacy_warehouse_requests;
CREATE POLICY tenant_isolation ON pharmacy_warehouse_requests
  USING (current_setting('app.is_platform_admin',true) = 'true' OR
    ("organizationId" = NULLIF(current_setting('app.current_organization_id',true),'')
      AND (NULLIF(current_setting('app.current_branch_id',true),'') IS NULL
        OR current_setting('app.current_branch_id',true) IN ("warehouseBranchId","branchId"))));

COMMIT;
