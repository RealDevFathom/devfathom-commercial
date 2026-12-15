BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS pharmacy_visual_return_dates_idx
  ON pharmacy_sale_returns ("organizationId", "branchId", "createdAt");

CREATE INDEX IF NOT EXISTS pharmacy_visual_return_lines_idx
  ON pharmacy_sale_return_lines ("organizationId", "branchId", "returnId");

CREATE INDEX IF NOT EXISTS pharmacy_visual_credit_idx
  ON pharmacy_khata_events ("organizationId", "branchId", "occurredAt");

CREATE INDEX IF NOT EXISTS pharmacy_visual_returns_idx
  ON pharmacy_purchase_returns ("organizationId", "branchId", "dispatchedAt");

COMMIT;
