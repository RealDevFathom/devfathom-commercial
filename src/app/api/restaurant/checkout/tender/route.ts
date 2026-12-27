import { after } from 'next/server';
import { captureServerEvent, getPostHogClient } from '@/lib/posthog-server';
import { applyTender } from '@/lib/restaurant/tenders';
import {
  moneyMutationRoute,
  serializeTenderResult,
  tenderBody,
} from '@/lib/restaurant/checkout-routes';

/**
 * POST /api/restaurant/checkout/tender
 *
 * Apply one tender to a bill — cash (with change from `cashReceived`), a card settled
 * through the MOCK adapter SALE path (optional tip), or an OTHER seam (optional tip).
 * When the tender brings the bill to full coverage the command settles it and allocates
 * its receipt number, atomically and exactly once. Gated on `payments:collect`;
 * idempotent on the device-scoped money key (a replay returns the original result and
 * creates no second tender/payment/movement/receipt).
 */
export const POST = moneyMutationRoute({
  schema: tenderBody,
  capability: 'payments:collect',
  obscureBillId: (data) => data.billId,
  run: async ({ ctx, data, actor, now }) => {
    const result = await applyTender(ctx.db, {
      billId: data.billId,
      tender: data.tender,
      actor,
      branchId: ctx.device.branchId,
      now,
    });
    if (result?.settled && !result.replayed && getPostHogClient()) {
      // The operator may have no web login; the event is then personless.
      const operator = await ctx.db.restaurantStaffProfile.findFirst({
        where: { id: actor.staffProfileId },
        select: { userId: true },
      });
      const properties = {
        bill_id: result.billId,
        branch_id: ctx.device.branchId,
        final_tender_type: result.type,
        final_tender_amount: Number(result.amount),
        tip_amount: Number(result.tipAmount),
      };
      // Sent after the response, so the register's transaction never waits on PostHog.
      try {
        after(() =>
          captureServerEvent('restaurant_bill_settled', properties, operator?.userId ?? undefined)
        );
      } catch {
        // No request scope to defer into: skip the event, never fail the tender.
      }
    }
    return serializeTenderResult(result);
  },
});
