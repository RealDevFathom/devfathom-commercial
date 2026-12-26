BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS "pharmacy_store_otps" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "phoneHash" TEXT NOT NULL,
    "otpHash" TEXT NOT NULL,
    "otpExpiresAt" TIMESTAMP(3) NOT NULL,
    "otpFailedAttempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pharmacy_store_otps_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "pharmacy_store_otps_organizationId_branchId_fkey" FOREIGN KEY ("organizationId", "branchId") REFERENCES "pharmacy_branches"("organizationId", "id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE TABLE IF NOT EXISTS "pharmacy_store_sessions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "phoneHash" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pharmacy_store_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "pharmacy_store_sessions_organizationId_branchId_fkey" FOREIGN KEY ("organizationId", "branchId") REFERENCES "pharmacy_branches"("organizationId", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT "pharmacy_store_sessions_organizationId_customerId_fkey" FOREIGN KEY ("organizationId", "customerId") REFERENCES "pharmacy_customers"("organizationId", "id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE TABLE IF NOT EXISTS "pharmacy_shop_orders" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "clientRequestKey" TEXT NOT NULL,
    "requestFingerprint" TEXT NOT NULL,
    "fulfillment" "PharmacyCustomerOrderFulfillment" NOT NULL,
    "addressLine" TEXT,
    "city" TEXT,
    "deliveryInstructions" TEXT,
    "lines" JSONB NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "prescriptionNeeded" BOOLEAN NOT NULL,
    "prescriptionFileRef" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "fulfillmentStatus" "PharmacyCustomerOrderStatus",
    "decidedByUserId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "orderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 1 AND 20),
    CHECK ("totalMinor" > 0 AND "revision" >= 0),
    CHECK ("prescriptionNeeded" = ("prescriptionFileRef" IS NOT NULL)),
    CHECK ((fulfillment = 'COLLECT' AND "addressLine" IS NULL AND city IS NULL AND "deliveryInstructions" IS NULL)
        OR (fulfillment = 'DELIVER' AND length(trim(COALESCE("addressLine", ''))) > 0 AND length(trim(COALESCE(city, ''))) > 0)),
    CHECK ((status = 'PENDING' AND "decidedByUserId" IS NULL AND "decidedAt" IS NULL AND "orderId" IS NULL)
        OR (status IN ('ACCEPTED', 'REJECTED') AND "decidedByUserId" IS NOT NULL AND "decidedAt" IS NOT NULL
            AND (status = 'ACCEPTED') = ("orderId" IS NOT NULL))),
    CONSTRAINT "pharmacy_shop_orders_pkey"  PRIMARY KEY ("id"),
    CONSTRAINT "pharmacy_shop_orders_organizationId_branchId_fkey" FOREIGN KEY ("organizationId", "branchId") REFERENCES "pharmacy_branches"("organizationId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    CONSTRAINT "pharmacy_shop_orders_organizationId_customerId_fkey" FOREIGN KEY ("organizationId", "customerId") REFERENCES "pharmacy_customers"("organizationId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    CONSTRAINT "pharmacy_shop_orders_organizationId_decidedByUserId_fkey" FOREIGN KEY ("organizationId", "decidedByUserId") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    CONSTRAINT "pharmacy_shop_orders_organizationId_branchId_orderId_fkey" FOREIGN KEY ("organizationId", "branchId", "orderId") REFERENCES "pharmacy_customer_orders"("organizationId", "branchId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX IF NOT EXISTS "store_otp_expiry" ON "pharmacy_store_otps"("organizationId", "branchId", "otpExpiresAt");

CREATE UNIQUE INDEX IF NOT EXISTS "store_otp_phone" ON "pharmacy_store_otps"("organizationId", "branchId", "phoneHash");

CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_store_sessions_tokenHash_key" ON "pharmacy_store_sessions"("tokenHash");

CREATE INDEX IF NOT EXISTS "pharmacy_store_sessions_organizationId_customerId_idx" ON "pharmacy_store_sessions"("organizationId", "customerId");

CREATE INDEX IF NOT EXISTS "store_session_expiry" ON "pharmacy_store_sessions"("organizationId", "branchId", "expiresAt");

CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_store_sessions_organizationId_id_key" ON "pharmacy_store_sessions"("organizationId", "id");

CREATE INDEX IF NOT EXISTS "shop_order_tracking" ON "pharmacy_shop_orders"("organizationId", "branchId", "customerId", "createdAt");

CREATE INDEX IF NOT EXISTS "shop_order_queue" ON "pharmacy_shop_orders"("organizationId", "branchId", "status", "createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "shop_order_request" ON "pharmacy_shop_orders"("organizationId", "customerId", "clientRequestKey");

CREATE UNIQUE INDEX IF NOT EXISTS "shop_order_native" ON "pharmacy_shop_orders"("organizationId", "branchId", "orderId");


DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['pharmacy_store_otps', 'pharmacy_store_sessions', 'pharmacy_shop_orders']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', target);
    EXECUTE format('DROP POLICY IF EXISTS tenant_branch_isolation ON %I', target);
    -- PostgreSQL applies the USING expression to writes as well.
    EXECUTE format($policy$
      CREATE POLICY tenant_branch_isolation ON %I
        USING (
          current_setting('app.is_platform_admin', true) = 'true' OR
          ("organizationId" = NULLIF(current_setting('app.current_organization_id', true), '')
            AND (NULLIF(current_setting('app.current_branch_id', true), '') IS NULL
              OR "branchId" = current_setting('app.current_branch_id', true)))
        )
    $policy$, target);
  END LOOP;
END;
$$;


-- Public sessions have no staff identity. Copy just the status in the same
-- transaction as each staff transition, leaving native order RLS unchanged.
CREATE OR REPLACE FUNCTION sync_pharmacy_shop_fulfillment_status()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.pharmacy_shop_orders SET "fulfillmentStatus" = NEW.status
    WHERE "organizationId" = NEW."organizationId" AND "branchId" = NEW."branchId"
      AND "customerId" = NEW."customerId" AND "orderId" = NEW.id AND status = 'ACCEPTED';
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sync_pharmacy_shop_fulfillment_status ON pharmacy_customer_orders;
CREATE TRIGGER sync_pharmacy_shop_fulfillment_status AFTER UPDATE OF status ON pharmacy_customer_orders
FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
EXECUTE FUNCTION sync_pharmacy_shop_fulfillment_status();

-- An old code or session must not regain access after a branch reopens.
CREATE OR REPLACE FUNCTION revoke_closed_branch_store_access()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior_branch text := current_setting('app.current_branch_id', true);
BEGIN
  PERFORM set_config('app.current_branch_id', NEW.id, true);
  DELETE FROM pharmacy_store_otps WHERE "organizationId" = NEW."organizationId" AND "branchId" = NEW.id;
  UPDATE pharmacy_store_sessions SET "revokedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    WHERE "organizationId" = NEW."organizationId" AND "branchId" = NEW.id AND "revokedAt" IS NULL;
  PERFORM set_config('app.current_branch_id', COALESCE(prior_branch, ''), true);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS revoke_closed_branch_store_access ON pharmacy_branches;
CREATE TRIGGER revoke_closed_branch_store_access AFTER UPDATE OF active ON pharmacy_branches
FOR EACH ROW WHEN (OLD.active AND NOT NEW.active) EXECUTE FUNCTION revoke_closed_branch_store_access();

COMMIT;
