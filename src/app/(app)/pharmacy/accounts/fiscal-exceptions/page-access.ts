import 'server-only';

import { TRPCError } from '@trpc/server';
import { readFiscalExceptionBranches } from '@/lib/pharmacy/accounts/fiscal-exceptions.reader';
import { recordTrpcAudit } from '@/server/audit';
import { createTRPCContext } from '@/server/trpc';

/** Page-only context. The CSV route's audited reader must keep using its incoming request. */
export async function loadFiscalExceptionBranches({ auditRefusal = true } = {}) {
  const ctx = await createTRPCContext();
  const start = Date.now();
  try {
    return await readFiscalExceptionBranches(ctx);
  } catch (cause) {
    if (auditRefusal) {
      await recordTrpcAudit({
        ctx: {
          ...ctx,
          audit: {
            ...ctx.audit,
            detail: { category: 'PHARMACY_ACCOUNTS', operation: 'READ', skipInput: true },
          },
        },
        path: 'pharmacyAccounts.fiscalExceptions',
        type: 'query',
        input: undefined,
        outcome: 'FAILURE',
        error: new TRPCError({
          code: cause instanceof TRPCError ? cause.code : 'INTERNAL_SERVER_ERROR',
          message: 'Fiscal evidence is unavailable.',
        }),
        durationMs: Date.now() - start,
      });
    }
    throw cause;
  }
}
