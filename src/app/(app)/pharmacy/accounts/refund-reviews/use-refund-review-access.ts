'use client';

import { trpc } from '@/lib/trpc';

export type ReviewBranch = { id: string; name: string };

/**
 * DEV-1073: which branches the signed-in person may review refunds at. The screen and its link
 * ask the server itself: `pharmacyProviderRefunds.open` applies the finance module, counter
 * access, branch reach and the manager rule, so nothing here repeats or loosens them. A branch
 * that refuses is simply not listed.
 */
export function useRefundReviewAccess() {
  const branches = trpc.pharmacySales.counterBranches.useQuery(undefined, { retry: false });
  const list = branches.data?.branches ?? [];
  const reads = trpc.useQueries((t) =>
    list.map((branch) => t.pharmacyProviderRefunds.open({ branchId: branch.id }, { retry: false }))
  );
  if (branches.isPending) return { state: 'loading' as const };
  if (branches.error) return { state: 'error' as const };
  if (reads.some((read) => read.isPending)) return { state: 'loading' as const };
  const reached = list.flatMap((branch, index) => {
    const read = reads[index];
    return read?.data ? [{ branch, rows: read.data, refetch: read.refetch }] : [];
  });
  if (reached.length === 0) {
    const refused = reads.some((read) => read.error?.data?.code === 'FORBIDDEN');
    if (refused || list.length === 0) return { state: 'denied' as const };
    return { state: 'error' as const };
  }
  return { state: 'allowed' as const, reached };
}
