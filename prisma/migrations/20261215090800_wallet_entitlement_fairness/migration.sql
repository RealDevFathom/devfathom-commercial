BEGIN;
SET LOCAL lock_timeout = '5s';

-- Queue priority only. A licence check must not modify the design or an update's retry state.
ALTER TABLE restaurant_wallet_tenant_config
  ADD COLUMN IF NOT EXISTS "lastUnlicensedAt" TIMESTAMP(3);

COMMIT;
