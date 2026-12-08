import { can, subjectFromSession, type Action } from '@/lib/abac';
import { PHARMACY_PROCEDURE_ENFORCED_GATES } from '@/lib/abac/pharmacy-procedure-enforced-gates';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { createTRPCContext } from '@/server/trpc';

/**
 * Page-level refusal for a signed-in person who lacks the capabilities a page's procedure
 * requires. The capabilities are read from the enforced-gates catalogue (so they cannot drift
 * from the procedure) and checked with the same `can` the procedure uses. No new rule: it only
 * keeps the page from rendering a screen whose every call the server would refuse.
 */
export async function pageCapabilityAllowed(procedure: string): Promise<boolean> {
  const actions = PHARMACY_PROCEDURE_ENFORCED_GATES[procedure] as readonly Action[] | undefined;
  if (!actions?.length) return false;
  try {
    const actor = await resolveTenantActor();
    if (!actor?.session.user) return false;
    const ctx = await createTRPCContext({
      session: actor.session,
      organization: actor.organization,
      support: actor.support,
    });
    if (!ctx.session?.user) return false;
    const subject = subjectFromSession(ctx.session.user);
    for (const action of actions) {
      const allowed = await can(subject, action, undefined, {
        db: ctx.db,
        source: 'TRPC',
        ip: ctx.requestMeta.ip,
      });
      if (!allowed) return false;
    }
    return true;
  } catch {
    return false;
  }
}
