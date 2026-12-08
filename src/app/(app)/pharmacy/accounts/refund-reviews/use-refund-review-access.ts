'use client';

import type { inferRouterOutputs } from '@trpc/server';

import { trpc } from '@/lib/trpc';
import type { AppRouter } from '@/server/routers/_app';

export type ReviewBranch = { id: string; name: string };

/**
 * DEV-1073: which branches the signed-in person may review refunds at. The screen and its link
 * ask the server itself: `pharmacyProviderRefunds.open` applies the finance module, counter
 * access, branch reach and the manager rule, so nothing here repeats or loosens them. A branch
 * that refuses (forbidden) is not listed. A branch whose read failed for any other reason is
 * listed as failed with a retry: that is never the same as "nothing is waiting".
 */
type Attempts = inferRouterOutputs<AppRouter>['pharmacyProviderRefunds']['open'];
export type ReviewBranchResult =
  | { branch: ReviewBranch; status: 'ready'; rows: Attempts }
  | { branch: ReviewBranch; status: 'failed'; retrying: boolean; retry: () => void };

export function useRefundReviewAccess() {
  const branches = trpc.pharmacySales.counterBranches.useQuery(undefined, { retry: false });
  const list = branches.data?.branches ?? [];
  const reads = trpc.useQueries((t) =>
    list.map((branch) => t.pharmacyProviderRefunds.open({ branchId: branch.id }, { retry: false }))
  );
  if (branches.isPending) return { state: 'loading' as const };
  if (branches.error) return { state: 'error' as const };
  if (reads.some((read) => read.isPending)) return { state: 'loading' as const };
  const reached = list.flatMap((branch, index): ReviewBranchResult[] => {
    const read = reads[index];
    if (!read) return [];
    if (read.data) return [{ branch, status: 'ready', rows: read.data }];
    if (read.error && read.error.data?.code !== 'FORBIDDEN')
      return [
        {
          branch,
          status: 'failed',
          retrying: read.isFetching,
          retry: () => void read.refetch(),
        },
      ];
    return [];
  });
  if (reached.length === 0) return { state: 'denied' as const };
  return { state: 'allowed' as const, reached };
}
