import { can, subjectFromSession } from '@/lib/abac';
import { hasModule } from '@/lib/entitlements';
import type { createTRPCContext } from '@/server/trpc';

type BrandMixContext = Awaited<ReturnType<typeof createTRPCContext>>;

/**
 * The permissions `pharmacySales.higherMarginBrandMix` accepts (marginScopeFor), and the module
 * its router is licensed under (`pharmacySales` in the module catalog). Keep these two lists in
 * step with the procedure: the Brand mix tab and page only mirror it, they never decide it.
 */
export const BRAND_MIX_MODULE = 'pharmacy-counter';
export const BRAND_MIX_ACTIONS = [
  'pharmacy:procurement',
  'pharmacy:dispense',
  'pharmacy:manage',
] as const;

/**
 * Whether to offer the Brand mix tab and page: the counter module is licensed and the person
 * holds any one of the permissions the procedure accepts. Display only: the procedure still
 * checks the permission and the branch itself. Any failure reads as no access.
 */
export async function readBrandMixAccess(ctx: BrandMixContext | null | undefined) {
  const user = ctx?.session?.user;
  if (!ctx || !user) return false;
  try {
    if (!hasModule(ctx.entitlements, BRAND_MIX_MODULE)) return false;
    const subject = subjectFromSession(user);
    for (const action of BRAND_MIX_ACTIONS) {
      if (await can(subject, action, undefined, { db: ctx.db, source: 'TRPC' })) return true;
    }
    return false;
  } catch {
    return false;
  }
}
