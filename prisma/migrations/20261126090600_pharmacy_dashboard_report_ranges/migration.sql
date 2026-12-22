BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS pharmacy_dashboard_sale_days
    ON pharmacy_sales ("organizationId", "branchId", "businessDate")
    WHERE status = 'COMPLETED';

COMMIT;
