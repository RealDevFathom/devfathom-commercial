// Branch assignments can change during a session. Validate each time a financial
// report becomes visible and drop the cached result when its last observer leaves.
export const financeQueryOptions = {
  gcTime: 0,
  staleTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: 'always',
} as const;

// A refetch can retain the previous successful result even after a refusal.
// Do not pass that data to a chart, detail panel, workbook or dashboard.
export function currentFinanceQuery<
  T extends {
    data?: unknown;
    error?: unknown;
    isError?: boolean;
    isFetching?: boolean;
    isPaused?: boolean;
    isPlaceholderData?: boolean;
  },
>(query: T) {
  return query.error ||
    query.isError ||
    query.isFetching ||
    query.isPaused ||
    query.isPlaceholderData
    ? { ...query, data: undefined }
    : query;
}
