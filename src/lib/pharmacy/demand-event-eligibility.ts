import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import { UNCONFIRMED_COUNTER_MISS } from './lost-sales';

const { outcome, inventoryRuleSnapshot } = UNCONFIRMED_COUNTER_MISS;

/**
 * For a caller-scoped query on pharmacy_unfulfilled_demand_events. Keep reviewed
 * search misses and exclude only the exact automatic UNKNOWN snapshot.
 * Orders and refills write an unvisited SERVICE_FAILURE for each successful allocation.
 * Match only their exact snapshots with generated CUIDs, even after release or checkout.
 * IS NOT TRUE preserves legacy events with absent JSON keys.
 */
export const ELIGIBLE_DEMAND_EVENT = Prisma.sql`
  NOT (
    outcome = ${outcome}::"PharmacyLostSaleOutcome"
    AND "inventoryRuleSnapshot" = ${JSON.stringify(inventoryRuleSnapshot.equals)}::jsonb
  )
  AND (
    reason = 'SERVICE_FAILURE' AND "saleUnit" = 'PACK' AND outcome = 'UNKNOWN'
    AND "requestedMedicineId" IS NOT NULL AND "requestedText" IS NOT NULL
    AND strength IS NULL AND form IS NULL AND presentation IS NULL
    AND NOT "consentRecorded" AND NOT "notifyOptIn"
    AND "saleId" IS NULL AND "terminalId" IS NULL AND "customerId" IS NULL
    AND "visitId" IS NULL AND "visitType" IS NULL AND "requestedQty" IS NULL
    AND "estimatedValueMinor" IS NULL AND "estimatedMarginMinor" IS NULL
    AND "unitPricePkrMinor" IS NULL AND "estLossPkrMinor" IS NULL AND "lossProbability" IS NULL
    AND "matchedProductId" IS NULL AND "matchConfidence" IS NULL
    AND "substituteProductId" IS NULL AND "resolvedAt" IS NULL AND "resolvedBySaleId" IS NULL
    AND "recoveredSaleLineId" IS NULL AND "recoveredAt" IS NULL
    AND "freeText" IS NULL AND status IN ('OPEN', 'CLOSED')
    AND (
      ("inventoryRuleSnapshot" = jsonb_build_object(
         'source', 'MKT_ORDER_RESERVATION',
         'orderId', "inventoryRuleSnapshot"->>'orderId',
         'orderLineId', "inventoryRuleSnapshot"->>'orderLineId')
       AND "inventoryRuleSnapshot"->>'orderId' ~ '^c[a-z0-9]{24}$'
       AND "inventoryRuleSnapshot"->>'orderLineId' ~ '^c[a-z0-9]{24}$')
      OR
      ("inventoryRuleSnapshot" = jsonb_build_object(
         'source', 'REFILL_SUBSCRIPTION_RESERVATION',
         'cycleId', "inventoryRuleSnapshot"->>'cycleId')
       AND "inventoryRuleSnapshot"->>'cycleId' ~ '^c[a-z0-9]{24}$')
    )
  ) IS NOT TRUE`;
