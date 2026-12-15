import 'server-only';

import {
  canReadPharmacyFinancialReports,
  canReadPharmacyOperationalReports,
} from '@/lib/pharmacy/finance-access';
import { hasModule } from '@/lib/entitlements';
import type { createTRPCContext } from '@/server/trpc';

type AdviceContext = Awaited<ReturnType<typeof createTRPCContext>>;

export type PharmacyAdviceAccess = { reorder: boolean; expiry: boolean };

/**
 * DEV-594: which advisory reports to offer in context on Purchasing and
 * Inventory. Mirrors the gates the report pages enforce — Pharmacy Reports
 * licensed plus `reports:operational` for replenishment, and additionally an
 * owner with `reports:financial` for the expiry advisor — so a link is never a
 * dead end. Display only: every report procedure still checks access itself.
 * Any failure reads as no access.
 */
export async function readPharmacyAdviceAccess(
  ctx: AdviceContext | null | undefined
): Promise<PharmacyAdviceAccess> {
  const none = { reorder: false, expiry: false };
  const session = ctx?.session;
  if (!ctx || !session?.user) return none;
  try {
    if (!hasModule(ctx.entitlements, 'pharmacy-reports')) return none;
    const reportCtx = { ...ctx, session };
    const reorder = await canReadPharmacyOperationalReports(reportCtx);
    const expiry =
      reorder &&
      session.user.role === 'ADMIN' &&
      (await canReadPharmacyFinancialReports(reportCtx));
    return { reorder, expiry };
  } catch {
    return none;
  }
}
