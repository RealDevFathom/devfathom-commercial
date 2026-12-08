-- A ready collection order with a linked counter sale can be closed as not collected by
-- an assigned employee, with a recorded reason. Keeps the earlier rule from
-- 20261208000600_pharmacy_ready_order_release (a ready order with no counter sale can be
-- cancelled or expired) and adds this one. Replaces only the transition guard.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION pharmacy_guard_customer_order_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."organizationId", NEW."branchId", NEW."customerId", NEW."placedByUserId", NEW."fulfillment", NEW."intendedPaymentMethod", NEW."addressLine", NEW."city", NEW."deliveryInstructions", NEW."reservationExpiresAt", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."organizationId", OLD."branchId", OLD."customerId", OLD."placedByUserId", OLD."fulfillment", OLD."intendedPaymentMethod", OLD."addressLine", OLD."city", OLD."deliveryInstructions", OLD."reservationExpiresAt", OLD."createdAt") THEN
    RAISE EXCEPTION 'customer order proposal payload is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD."status" = NEW."status" AND OLD."counterSaleId" IS NULL AND NEW."counterSaleId" IS NOT NULL
     AND (NEW."runnerUserId", NEW."acceptedAt", NEW."packedAt", NEW."readyAt", NEW."outForDeliveryAt", NEW."completedAt", NEW."cancelledAt", NEW."expiredAt")
       IS NOT DISTINCT FROM
       (OLD."runnerUserId", OLD."acceptedAt", OLD."packedAt", OLD."readyAt", OLD."outForDeliveryAt", OLD."completedAt", OLD."cancelledAt", OLD."expiredAt") THEN
    RETURN NEW;
  END IF;
  IF OLD."status"::text IN ('COMPLETED', 'CANCELLED', 'EXPIRED', 'RETURNED') THEN
    RAISE EXCEPTION 'customer order is already terminal' USING ERRCODE = '55000';
  END IF;
  IF NOT (
    (OLD."status" = 'PROPOSED' AND NEW."status" IN ('ACCEPTED', 'CANCELLED', 'EXPIRED')) OR
    (OLD."status" = 'ACCEPTED' AND NEW."status" IN ('PACKING', 'CANCELLED', 'EXPIRED')) OR
    (OLD."status" = 'PACKING' AND NEW."status" IN ('READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY', 'CANCELLED', 'EXPIRED')) OR
    (OLD."status" = 'READY_FOR_COLLECTION' AND NEW."status" IN ('CANCELLED', 'EXPIRED')
      AND OLD."counterSaleId" IS NULL AND NEW."counterSaleId" IS NULL) OR
    (OLD."status" = 'READY_FOR_COLLECTION' AND OLD.fulfillment = 'COLLECT' AND NEW."status" = 'CANCELLED'
      AND NEW."cancelledAt" IS NOT NULL AND pharmacy_customer_order_access(NULL)
      AND (NEW.id, NEW."counterSaleId", NEW."runnerUserId", NEW."acceptedAt", NEW."packedAt",
           NEW."readyAt", NEW."outForDeliveryAt", NEW."completedAt", NEW."expiredAt", NEW."deliveryDistanceMeters")
          IS NOT DISTINCT FROM
          (OLD.id, OLD."counterSaleId", OLD."runnerUserId", OLD."acceptedAt", OLD."packedAt",
           OLD."readyAt", OLD."outForDeliveryAt", OLD."completedAt", OLD."expiredAt", OLD."deliveryDistanceMeters")
      AND EXISTS (
        SELECT 1 FROM pharmacy_branch_assignments a
        JOIN users u ON u."organizationId" = a."organizationId" AND u.id = a."userId" AND u.status = 'ACTIVE'
        WHERE a."organizationId" = OLD."organizationId" AND a."branchId" = OLD."branchId"
          AND a."userId" = current_setting('app.current_user_id', true) AND a.active
          AND NOT EXISTS (
            SELECT 1 FROM organization_role_permissions denied
            WHERE denied."organizationId" = u."organizationId" AND denied."organizationRoleId" = u."organizationRoleId"
              AND denied.effect = 'DENY' AND denied.capability IN ('*', 'pharmacy:*', 'pharmacy:orders')
          )
      ) AND EXISTS (
        SELECT 1 FROM pharmacy_customer_order_events e
        WHERE e."organizationId" = OLD."organizationId" AND e."branchId" = OLD."branchId" AND e."orderId" = OLD.id
          AND e."actorUserId" = current_setting('app.current_user_id', true)
          AND e.kind = 'CANCELLED' AND e."fromStatus" = 'READY_FOR_COLLECTION' AND e."toStatus" = 'CANCELLED'
          AND e.detail->>'action' = 'NOT_COLLECTED' AND length(trim(e.detail->>'reason')) BETWEEN 1 AND 160
      )) OR
    (OLD."status" IN ('READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY') AND NEW."status" = 'COMPLETED') OR
    (OLD."status" IN ('READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY') AND NEW."status"::text = 'RETURNED'
      AND EXISTS (SELECT 1 FROM pharmacy_order_delivery_evidence e WHERE e."organizationId"=OLD."organizationId" AND e."branchId"=OLD."branchId" AND e."orderId"=OLD.id AND e.action='PHYSICAL_RETURN'))
  ) THEN
    RAISE EXCEPTION 'illegal customer order transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
