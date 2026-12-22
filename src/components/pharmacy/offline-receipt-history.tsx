import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { StatusPill } from '@/components/ui/status-pill';
import { workspaceTimezone } from '@/lib/timezone';
import { trpc } from '@/lib/trpc';

/** A date and time on the pharmacy's own clock, never the browser's: "8 Dec 2026, 2:05 AM". */
export function formatCounterTime(
  value: Date | string | null,
  empty: string,
  timeZone: string | null | undefined
): string {
  if (!value) return empty;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return empty;
  return new Intl.DateTimeFormat('en-PK', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: workspaceTimezone(timeZone),
  }).format(date);
}

function receiptReason(reason: string) {
  switch (reason) {
    case 'MANAGER_REJECTED':
      return 'Rejected by a manager';
    case 'MANAGER_RETRIED':
      return 'A manager retried the sale successfully.';
    case 'MANAGER_QUARANTINED':
      return 'A manager set the receipt aside for review.';
    case 'DRAWER_NOT_OPEN':
      return 'The drawer was closed.';
    case 'DAY_CLOSED':
      return 'The shop day was closed.';
    case 'PERIOD_CLOSED':
      return 'The accounting period was closed.';
    case 'offline_selling_off':
      return 'Offline selling was switched off.';
    case 'quota_exhausted':
    case 'QUOTA_EXHAUSTED':
    case 'INSUFFICIENT_STOCK':
      return 'There was not enough stock available for this sale.';
    case 'ACTION_DENIED':
      return 'The action was not permitted.';
    default:
      return 'No further details are available.';
  }
}

export function OfflineReceiptHistory({
  branchId,
  timeZone,
  renderHeldCash,
}: {
  branchId: string;
  timeZone: string | null | undefined;
  renderHeldCash?: (eventId: string, onResolved: () => void) => ReactNode;
}) {
  const [pages, setPages] = useState<{ at: string; id: string }[]>([]);
  const history = trpc.pharmacyOffline.refusedReceipts.useQuery(
    { branchId, after: pages.at(-1) },
    { retry: false, refetchOnMount: 'always', gcTime: 0 }
  );
  const code = history.error?.data?.code;
  const denied = code === 'FORBIDDEN' || code === 'UNAUTHORIZED';
  const loading = history.isLoading || history.isFetching || history.isPlaceholderData;
  const next = loading || history.isError || history.isPaused ? null : history.data?.nextCursor;

  return (
    <section className="space-y-2 border-t border-border-subtle pt-4">
      <h3 className="text-sm font-semibold text-text-strong">Offline receipt history</h3>
      {denied ? (
        <p role="alert" className="text-sm text-destructive">
          You do not have permission to view this branch’s receipt history.
        </p>
      ) : history.isPaused ? (
        <p role="status" className="text-sm text-text-muted">
          Receipt history will load when you reconnect.
        </p>
      ) : loading ? (
        <p role="status" className="text-sm text-text-muted">
          Loading receipt history…
        </p>
      ) : history.isError ? (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          Receipt history could not be loaded.
          <Button size="touch" variant="outline" onClick={() => void history.refetch()}>
            Reload
          </Button>
        </p>
      ) : !history.data?.rows.length ? (
        <p className="text-sm text-text-muted">No offline receipt history for this branch.</p>
      ) : (
        <ul className="divide-y divide-border-subtle text-sm">
          {history.data.rows.map((row) => (
            <li key={row.id} className="space-y-1 py-2 wrap-anywhere">
              <strong>
                Receipt {row.receiptNumber} · {row.device.name}
              </strong>
              <p>
                {row.kind === 'REFUSED' ? (
                  <StatusPill status="refused" label="Refused" tone="warning" />
                ) : row.kind === 'REJECTED' ? (
                  <StatusPill status="rejected" label="Rejected" tone="danger" />
                ) : row.kind === 'RETRIED' ? (
                  <StatusPill status="retried" label="Booked after review" tone="success" />
                ) : row.kind === 'QUARANTINED' ? (
                  <StatusPill status="quarantined" label="Quarantined" tone="warning" />
                ) : (
                  <StatusPill status="event" label="Receipt event" tone="neutral" />
                )}{' '}
                <span className="inline-block">
                  · {formatCounterTime(row.createdAt, 'Unknown time', timeZone)}
                </span>
              </p>
              <p>{receiptReason(row.reason)}</p>
              {row.cashState === 'held' && renderHeldCash?.(row.id, () => void history.refetch())}
              {row.cashState === 'resolved' && <p>Cash resolved</p>}
            </li>
          ))}
        </ul>
      )}
      {!denied && !history.isPaused && (pages.length > 0 || next) && (
        <nav aria-label="Receipt history pages" className="flex flex-wrap gap-2">
          <Button
            className="min-h-11"
            variant="outline"
            disabled={!pages.length || loading}
            onClick={() => setPages((p) => p.slice(0, -1))}
          >
            Previous
          </Button>
          <Button
            className="min-h-11"
            variant="outline"
            disabled={!next || loading}
            onClick={() => {
              if (next) setPages((p) => [...p, next]);
            }}
          >
            Next
          </Button>
        </nav>
      )}
    </section>
  );
}
