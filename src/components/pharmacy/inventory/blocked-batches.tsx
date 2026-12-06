import Link from 'next/link';

import { Button, buttonVariants } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { Textarea } from '@/components/ui/textarea';
import { RELEASE_REASON_MAX, RELEASE_REASON_MIN } from '@/lib/pharmacy/batch-release';
import { batchPhrase } from '@/lib/pharmacy/unrecorded-batch';

export type BlockedBatchRow = {
  batchId: string;
  medicineName: string;
  batchNumber: string | null;
  onHandUnits: number;
  recalls: { reference: string; open: boolean }[];
  openRecalls: { reference: string; open: boolean }[];
};

export type ReleasedBatchRow = {
  batchId: string;
  medicineName: string;
  batchNumber: string | null;
  releasedByName: string;
  /** Already written in the branch's local time. */
  releasedAtLabel: string;
};

export type BlockedBatchesProps = {
  branchId: string;
  branchName: string;
  blocked: BlockedBatchRow[];
  released: ReleasedBatchRow[];
  /** Holds pharmacy:safety. Only the server decides whether a release is accepted. */
  canRelease: boolean;
  /** The batch whose confirmation step is open, if any. */
  releasingBatchId: string | null;
  /** Server action that carries `action=release-batch`. */
  action: (data: FormData) => void | Promise<void>;
};

const quiet = 'text-xs text-text-muted';

function unitsLabel(units: number) {
  return `${units.toLocaleString('en-PK')} ${units === 1 ? 'unit' : 'units'}`;
}

function recallList(recalls: { reference: string }[]) {
  return recalls.map((recall) => `“${recall.reference}”`).join(', ');
}

function blockedReason(row: BlockedBatchRow, canRelease: boolean): string | null {
  if (row.openRecalls.length)
    return `Cannot be released yet: ${row.openRecalls.length === 1 ? 'recall' : 'recalls'} ${recallList(row.openRecalls)} ${row.openRecalls.length === 1 ? 'is' : 'are'} still open. Close ${row.openRecalls.length === 1 ? 'it' : 'them'} after reconciliation first.`;
  if (!canRelease)
    return 'Only a pharmacist with the safety permission can release this batch. Ask one to release it.';
  return null;
}

/**
 * Recalled batches the branch holds, still blocked after their recall closed or was reversed.
 * Nothing here releases a batch by itself: the pharmacist opens a confirmation step and gives a
 * reason, and the server decides whether the release is accepted.
 */
export function BlockedBatches({
  branchId,
  branchName,
  blocked,
  released,
  canRelease,
  releasingBatchId,
  action,
}: BlockedBatchesProps) {
  const openLink = (batchId: string) =>
    `/pharmacy/inventory?${new URLSearchParams({ branch: branchId, release: batchId })}#recalled-batches`;
  const closeLink = `/pharmacy/inventory?${new URLSearchParams({ branch: branchId })}#recalled-batches`;

  return (
    <div id="recalled-batches">
      <SectionCard title="Recalled batches" eyebrow="Safety · release">
        <p className="mb-4 text-sm text-text-muted">
          Closing or reversing a recall never puts a batch back on sale. Each batch stays blocked
          until a pharmacist releases it here, with a reason.
        </p>
        {blocked.length ? (
          <ul className="space-y-3">
            {blocked.map((row) => {
              const why = blockedReason(row, canRelease);
              const confirming = !why && releasingBatchId === row.batchId;
              const title = `${row.medicineName} · ${batchPhrase(row.batchNumber, 'batch')}`;
              return (
                <li
                  className="min-w-0 rounded-[var(--radius-sm)] border border-border-subtle p-3"
                  key={row.batchId}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium break-words text-text-strong">{title}</p>
                      <p className={quiet}>
                        {unitsLabel(row.onHandUnits)} on hand at {branchName}
                      </p>
                      <p className={quiet}>
                        {row.recalls.length
                          ? `Recalls: ${row.recalls
                              .map(
                                (recall) =>
                                  `“${recall.reference}” (${recall.open ? 'still open' : 'closed'})`
                              )
                              .join(', ')}`
                          : 'No recall on record covers this batch.'}
                      </p>
                    </div>
                    <StatusPill status="Recalled" tone="danger" />
                  </div>
                  {why ? (
                    <p className="mt-3 text-sm text-text-body" data-testid="release-blocked">
                      {why}
                    </p>
                  ) : confirming ? (
                    <form
                      action={action}
                      className="mt-3 space-y-3"
                      aria-label={`Release ${title}`}
                    >
                      <input name="action" type="hidden" value="release-batch" />
                      <input name="branchId" type="hidden" value={branchId} />
                      <input name="batchId" type="hidden" value={row.batchId} />
                      <p className="text-sm font-medium text-text-strong">
                        Confirm release of this batch
                      </p>
                      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
                        <dt className="text-text-muted">Medicine</dt>
                        <dd className="break-words text-text-strong">{row.medicineName}</dd>
                        <dt className="text-text-muted">Batch</dt>
                        <dd className="break-words text-text-strong">
                          {batchPhrase(row.batchNumber, 'Batch')}
                        </dd>
                        <dt className="text-text-muted">Branch</dt>
                        <dd className="text-text-strong">{branchName}</dd>
                        <dt className="text-text-muted">On hand</dt>
                        <dd className="text-text-strong tabular-nums">
                          {unitsLabel(row.onHandUnits)}
                        </dd>
                      </dl>
                      <p className={quiet}>
                        Releasing puts this batch back on sale at every branch that holds it.
                      </p>
                      <label className="block text-sm" htmlFor={`release-reason-${row.batchId}`}>
                        Reason for release
                      </label>
                      <Textarea
                        id={`release-reason-${row.batchId}`}
                        maxLength={RELEASE_REASON_MAX}
                        minLength={RELEASE_REASON_MIN}
                        name="reason"
                        required
                        rows={3}
                      />
                      <p className={quiet}>
                        {RELEASE_REASON_MIN} to {RELEASE_REASON_MAX} characters. It is kept in the
                        audit log with your name.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="submit" variant="destructive" className="min-h-11">
                          Confirm release
                        </Button>
                        <Link
                          className={buttonVariants({
                            variant: 'secondary',
                            className: 'min-h-11',
                          })}
                          href={closeLink}
                        >
                          Cancel
                        </Link>
                      </div>
                    </form>
                  ) : (
                    <div className="mt-3">
                      <Link
                        className={buttonVariants({ variant: 'secondary', className: 'min-h-11' })}
                        href={openLink(row.batchId)}
                      >
                        Release batch
                      </Link>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="rounded-[var(--radius-sm)] bg-surface-sunken p-5 text-sm text-text-muted">
            No recalled batch is waiting at {branchName}.
          </p>
        )}
        {released.length ? (
          <div className="mt-5">
            <h3 className="font-mono text-[0.625rem] tracking-wide text-text-muted uppercase">
              Released lately
            </h3>
            <ul className="mt-2 space-y-2">
              {released.map((row) => (
                <li className="text-sm text-text-body" key={row.batchId}>
                  <span className="font-medium break-words text-text-strong">
                    {row.medicineName} · {batchPhrase(row.batchNumber, 'batch')}
                  </span>{' '}
                  released by {row.releasedByName}, {row.releasedAtLabel}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </SectionCard>
    </div>
  );
}
