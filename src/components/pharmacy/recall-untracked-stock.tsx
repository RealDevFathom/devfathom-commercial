'use client';

import { Button } from '@/components/ui/button';
import { StatusPill } from '@/components/ui/status-pill';
import { trpc } from '@/lib/trpc';
import { untrackedUnitsLabels, type RecallUntrackedStockRow } from '@/lib/pharmacy/untracked-stock';

/** What staff are told, in plain words, about stock that no batch recall can single out. */
export const UNTRACKED_RECALL_DISCLAIMER =
  'Batch and expiry were not recorded when this stock came in, so it cannot be matched to the ' +
  'recall automatically. Check it by hand against the recalled batch.';

type Branch = { branchId: string; branchName: string; acknowledged: boolean; rows: Row[] };
type Row = RecallUntrackedStockRow;

function byBranch(rows: readonly Row[]): Branch[] {
  const branches = new Map<string, Branch>();
  for (const row of rows) {
    const branch = branches.get(row.branchId) ?? {
      branchId: row.branchId,
      branchName: row.branchName,
      acknowledged: row.acknowledged,
      rows: [],
    };
    branch.rows.push(row);
    branches.set(row.branchId, branch);
  }
  return [...branches.values()];
}

/**
 * Untracked stock of a recalled medicine at the branches the viewer reaches, with the existing
 * branch acknowledgement. It informs and records an acknowledgement only: nothing is quarantined,
 * blocked or moved from here.
 */
export function RecallUntrackedStockView({
  title,
  rows,
  loading,
  error,
  pending,
  ackError,
  onRetry,
  onAcknowledge,
}: {
  title: string;
  rows?: readonly Row[];
  loading?: boolean;
  error?: boolean;
  pending?: boolean;
  ackError?: string;
  onRetry: () => void;
  onAcknowledge: (branchId: string) => Promise<unknown>;
}) {
  const branches = rows ? byBranch(rows) : [];
  const open = rows?.some((row) => row.recallOpen) ?? false;
  const waiting = open ? branches.filter((branch) => !branch.acknowledged) : [];
  // Only the server knows every branch the recall touches; the rows are just the ones shown here.
  const everyBranchAcknowledged = rows?.every((row) => row.allBranchesAcknowledged) ?? false;
  return (
    <li className="space-y-3 py-5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        {rows && branches.length > 0 ? (
          waiting.length > 0 ? (
            <StatusPill status="needs-check" tone="warning" label="Check by hand" />
          ) : open && everyBranchAcknowledged ? (
            // Every branch has seen it, but the recall is still open until a person closes it.
            <StatusPill status="open" tone="info" label="All acknowledged, still open" />
          ) : open ? (
            // The branches listed here have acknowledged; others the recall touches have not.
            <StatusPill status="needs-check" tone="warning" label="Others still to acknowledge" />
          ) : (
            // A closed recall still lists stock: never green, which reads as "this stock is safe".
            <StatusPill status="closed" tone="neutral" label="Recall closed" />
          )
        ) : null}
      </div>
      {loading ? (
        <p role="status" className="text-sm text-text-muted">
          Loading untracked stock…
        </p>
      ) : error || !rows ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm">
            Could not load untracked stock for this recall. Do not treat it as all clear. No stock
            has been changed.
          </p>
          <Button variant="outline" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : branches.length === 0 ? (
        <p className="text-sm text-text-muted">
          No untracked stock of this medicine at the branches you can see.
        </p>
      ) : (
        <div className="space-y-3">
          <p
            role="note"
            className="rounded-[var(--radius-sm)] border border-warning/30 bg-warning/10 p-3 text-sm text-text-body"
          >
            {UNTRACKED_RECALL_DISCLAIMER}
          </p>
          {waiting.length > 0 ? (
            <p role="status" className="text-sm font-medium text-text-strong">
              This recall is not all clear: {waiting.length}{' '}
              {waiting.length === 1 ? 'branch has' : 'branches have'} untracked stock still to
              check.
            </p>
          ) : null}
          {open && waiting.length === 0 ? (
            <p className="text-sm text-text-muted">
              {everyBranchAcknowledged
                ? 'Every branch has acknowledged this recall. It stays open until a person closes it.'
                : 'The branches listed here have acknowledged this recall. Other branches it touches still have to acknowledge it, so the recall is still open.'}
            </p>
          ) : null}
          {ackError ? (
            <p role="alert" className="text-sm text-destructive">
              {ackError}
            </p>
          ) : null}
          <ul className="divide-y divide-border-subtle rounded-[var(--radius-sm)] border border-border-subtle">
            {branches.map((branch) => (
              <li
                key={branch.branchId}
                className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="font-medium text-text-strong">{branch.branchName}</p>
                  <ul className="mt-1 space-y-0.5 text-sm tabular-nums">
                    {branch.rows.map((row) => (
                      <li
                        key={row.stockLocationId}
                        className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4"
                      >
                        <span className="min-w-0 break-words">{row.locationName}</span>
                        <span className="flex flex-col sm:shrink-0 sm:text-right">
                          {untrackedUnitsLabels(row).map((label) => (
                            <span key={label}>{label}</span>
                          ))}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                {row0(branch).recallOpen ? (
                  branch.acknowledged ? (
                    <StatusPill status="acknowledged" tone="success" label="Branch acknowledged" />
                  ) : (
                    <Button
                      size="touch"
                      variant="outline"
                      disabled={pending}
                      aria-label={`Acknowledge ${branch.branchName} recall`}
                      onClick={() => {
                        void onAcknowledge(branch.branchId).catch(() => undefined);
                      }}
                    >
                      Acknowledge branch
                    </Button>
                  )
                ) : null}
              </li>
            ))}
          </ul>
          {open ? (
            <p className="text-xs text-text-muted">
              Acknowledging records that this branch has seen this recall. It does not quarantine,
              block or move any stock.
            </p>
          ) : null}
        </div>
      )}
    </li>
  );
}

const row0 = (branch: Branch) => branch.rows[0]!;

/**
 * Every confirmed recall on the page, from ONE read (the server resolves the viewer's branch reach
 * once and reads notices and balances once for all of them).
 */
export function RecallUntrackedStockList({
  items,
}: {
  items: ReadonlyArray<{ recallNoticeId: string; title: string }>;
}) {
  const ids = items.map((item) => item.recallNoticeId);
  const query = trpc.pharmacyInventory.drapRecallUntrackedStock.useQuery(
    { recallNoticeIds: ids },
    { retry: false, enabled: ids.length > 0 }
  );
  const acknowledge = trpc.pharmacyInventory.acknowledgeRecall.useMutation();
  const rows = query.data as readonly Row[] | undefined;
  return (
    <>
      {items.map((item) => (
        <RecallUntrackedStockView
          key={item.recallNoticeId}
          title={item.title}
          rows={rows?.filter((row) => row.recallNoticeId === item.recallNoticeId)}
          loading={query.isLoading}
          error={query.isError}
          pending={query.isFetching || acknowledge.isPending}
          ackError={acknowledge.error?.message}
          onRetry={() => void query.refetch()}
          onAcknowledge={async (branchId) => {
            await acknowledge.mutateAsync({ branchId, recallNoticeId: item.recallNoticeId });
            await query.refetch();
          }}
        />
      ))}
    </>
  );
}
