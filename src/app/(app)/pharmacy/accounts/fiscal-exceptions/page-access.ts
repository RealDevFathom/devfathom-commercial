import 'server-only';

import { readFiscalExceptionBranches } from '@/lib/pharmacy/accounts/fiscal-exceptions.reader';
import { createTRPCContext } from '@/server/trpc';

/** Page-only context. The CSV route's audited reader must keep using its incoming request. */
export async function loadFiscalExceptionBranches() {
  return readFiscalExceptionBranches(await createTRPCContext());
}
