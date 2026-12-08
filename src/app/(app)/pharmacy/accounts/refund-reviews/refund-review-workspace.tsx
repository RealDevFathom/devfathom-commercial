'use client';

import type { inferRouterOutputs } from '@trpc/server';
import { useState, type FormEvent } from 'react';

import { useEntitlements } from '@/components/entitlements-provider';

import { useCounterDeviceId } from '@/components/pharmacy/counter/use-counter-device-id';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { counterErrorMessage } from '@/lib/pharmacy/counter-messages';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import { trpc } from '@/lib/trpc';
import type { AppRouter } from '@/server/routers/_app';

import { useRefundReviewAccess, type ReviewBranch } from './use-refund-review-access';

type Attempt = inferRouterOutputs<AppRouter>['pharmacyProviderRefunds']['open'][number];
type Decision = 'BOOK' | 'RELEASE';

const RECHECK_RESULT = {
  BOOKED: 'The provider confirmed the refund and it is now recorded.',
  DECLINED: 'The provider did not refund this. It is closed and nothing was recorded.',
  WAITING: 'The provider has not answered yet. Check again in a few minutes.',
  NEEDS_REVIEW: 'The provider could not tell us. A person still needs to check with them.',
  UNCHANGED: 'Nothing changed. The provider has still not said either way.',
  SKIPPED: 'Nothing changed.',
} as const;

const money = (minor: number) => `PKR ${formatMinor(minor)}`;
const when = (value: Date | string) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value)
  );

/** How long a refund has been open, in the two largest units. */
export function openFor(since: Date | string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - new Date(since).getTime()) / 60_000));
  if (minutes < 1) return 'Under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export function RefundReviewWorkspace({ focusBranchId }: { focusBranchId?: string }) {
  const access = useRefundReviewAccess();
  if (access.state === 'loading') return <p role="status">Loading refunds…</p>;
  if (access.state === 'error')
    return <p role="alert">Could not load refunds. Check your connection and try again.</p>;
  if (access.state === 'denied')
    return (
      <SectionCard title="No access" titleLevel={2}>
        <p>Only a manager or owner can review a refund that did not finish.</p>
      </SectionCard>
    );
  const reached = [...access.reached].sort(
    (a, b) => Number(b.branch.id === focusBranchId) - Number(a.branch.id === focusBranchId)
  );
  return (
    <div className="space-y-6">
      {reached.map(({ branch, rows }) => (
        <BranchRefunds key={branch.id} branch={branch} rows={rows} />
      ))}
    </div>
  );
}

function BranchRefunds({ branch, rows }: { branch: ReviewBranch; rows: Attempt[] }) {
  const utils = trpc.useUtils();
  const recheck = trpc.pharmacyProviderRefunds.recheck.useMutation();
  const [now] = useState(() => Date.now());
  const [notice, setNotice] = useState<{ attemptId: string; text: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [settling, setSettling] = useState<{ attempt: Attempt; decision: Decision } | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);

  const refresh = () => utils.pharmacyProviderRefunds.open.invalidate({ branchId: branch.id });
  async function checkAgain(attempt: Attempt) {
    setFailure(null);
    setNotice(null);
    setOutcome(null);
    try {
      const result = await recheck.mutateAsync({ branchId: branch.id, attemptId: attempt.id });
      setNotice({ attemptId: attempt.id, text: RECHECK_RESULT[result.outcome] });
      await refresh();
    } catch (error) {
      setFailure(counterErrorMessage(error));
    }
  }

  return (
    <SectionCard title={branch.name} titleLevel={2}>
      <div className="space-y-4">
        {outcome ? (
          <p role="status" className="text-sm text-text-body">
            {outcome}
          </p>
        ) : null}
        {failure ? (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        ) : null}
        {rows.length === 0 ? (
          <p>No refunds are waiting</p>
        ) : (
          <Table
            containerProps={{
              role: 'region',
              'aria-label': `Refunds waiting at ${branch.name}`,
              tabIndex: 0,
              className:
                'overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
            }}
          >
            <TableHeader>
              <TableRow>
                <TableHead>Started</TableHead>
                <TableHead>Receipt</TableHead>
                <TableHead>Paid with</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Where it stands</TableHead>
                <TableHead>Open for</TableHead>
                <TableHead className="text-right">What you can do</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="whitespace-nowrap">{when(row.createdAt)}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {row.receiptNumber === null ? 'No receipt number' : `#${row.receiptNumber}`}
                  </TableCell>
                  <TableCell>
                    {row.tenderLabel}
                    <span className="block text-xs text-text-muted">{row.providerName}</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums whitespace-nowrap">
                    {money(row.amountMinor)}
                  </TableCell>
                  <TableCell>
                    <StatusPill
                      status={row.needsReview ? 'warning' : 'info'}
                      label={row.statusText}
                    />
                    {row.providerApproved ? (
                      <span className="mt-1 block text-xs text-text-muted">
                        The provider approved it. It only needs recording.
                      </span>
                    ) : null}
                    {row.note ? (
                      <span className="mt-1 block max-w-xs text-xs text-text-muted">
                        {row.note}
                      </span>
                    ) : null}
                    {notice?.attemptId === row.id ? (
                      <span role="status" className="mt-1 block text-xs text-text-body">
                        {notice.text}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">{openFor(row.createdAt, now)}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="touch"
                        className="rounded-control"
                        disabled={recheck.isPending}
                        onClick={() => void checkAgain(row)}
                      >
                        Check again
                      </Button>
                      {row.needsReview ? (
                        <Button
                          type="button"
                          size="touch"
                          className="rounded-control"
                          onClick={() => {
                            setOutcome(null);
                            setSettling({ attempt: row, decision: 'BOOK' });
                          }}
                        >
                          Record as refunded
                        </Button>
                      ) : null}
                      {row.needsReview && !row.providerApproved ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="touch"
                          className="rounded-control"
                          onClick={() => {
                            setOutcome(null);
                            setSettling({ attempt: row, decision: 'RELEASE' });
                          }}
                        >
                          Close without a refund
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {rows.length >= 100 ? (
          <p className="text-sm text-text-muted">
            Showing the newest 100 refunds. Settle some to see the rest.
          </p>
        ) : null}
        {settling ? (
          <SettleForm
            key={`${settling.attempt.id}:${settling.decision}`}
            branch={branch}
            attempt={settling.attempt}
            decision={settling.decision}
            onCancel={() => setSettling(null)}
            onDone={async (text) => {
              setSettling(null);
              setOutcome(text);
              await refresh();
            }}
          />
        ) : null}
      </div>
    </SectionCard>
  );
}

function SettleForm({
  branch,
  attempt,
  decision,
  onCancel,
  onDone,
}: {
  branch: ReviewBranch;
  attempt: Attempt;
  decision: Decision;
  onCancel: () => void;
  onDone: (text: string) => Promise<void>;
}) {
  const resolve = trpc.pharmacyProviderRefunds.resolve.useMutation();
  const { organizationId } = useEntitlements();
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const deviceId = useCounterDeviceId({
    organizationId: organizationId ?? '',
    branchId: branch.id,
  });
  const booking = decision === 'BOOK';
  const noteOk = note.trim().length >= 3 && note.trim().length <= 200;
  const referenceOk = !booking || reference.trim().length > 0;
  const counterOk = !booking || deviceId !== null;
  const amount = money(attempt.amountMinor);

  function review(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    if (noteOk && referenceOk && counterOk) setConfirming(true);
  }
  async function confirm() {
    setFailure(null);
    try {
      const base = { branchId: branch.id, attemptId: attempt.id, note: note.trim() };
      const result = await resolve.mutateAsync(
        booking
          ? { ...base, decision: 'BOOK', providerRef: reference.trim(), deviceId: deviceId ?? '' }
          : { ...base, decision: 'RELEASE' }
      );
      await onDone(
        result.outcome === 'BOOKED'
          ? `The ${amount} refund is recorded.`
          : `The ${amount} refund is closed. Nothing was recorded.`
      );
    } catch (error) {
      setConfirming(false);
      setFailure(counterErrorMessage(error));
    }
  }

  const heading = booking ? 'Record this refund' : 'Close this refund without recording it';
  return (
    <form
      onSubmit={review}
      aria-label={heading}
      className="space-y-4 rounded-md border border-border-subtle bg-surface-sunken p-4"
    >
      <h3 className="text-base font-semibold text-text-strong">
        {heading} ({amount})
      </h3>
      {failure ? (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      ) : null}
      {confirming ? (
        <div className="space-y-4">
          <p role="alert" className="text-sm text-text-body">
            {booking
              ? `This records a ${amount} refund against the customer's original payment, on today's open business day at this counter. The provider reference you entered is kept with it. It cannot be undone here.`
              : `This closes the ${amount} refund without recording any money. The customer's payment stays as it was, and the refund no longer stops the shift or day from closing. Only do this if the payment company confirmed it did not refund the customer.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="touch"
              className="rounded-control"
              disabled={resolve.isPending}
              onClick={() => void confirm()}
            >
              {booking ? 'Yes, record the refund' : 'Yes, close without a refund'}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="touch"
              className="rounded-control"
              disabled={resolve.isPending}
              onClick={() => setConfirming(false)}
            >
              Go back
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="text-sm text-text-muted">
            {booking
              ? 'Use this only after the payment company confirmed it refunded the customer.'
              : 'Use this only after the payment company confirmed it did not refund the customer.'}
          </p>
          {booking ? (
            <div className="grid gap-2">
              <Label htmlFor={`ref-${attempt.id}`}>Reference from the payment company</Label>
              <Input
                id={`ref-${attempt.id}`}
                value={reference}
                maxLength={128}
                aria-invalid={submitted && !referenceOk}
                onChange={(event) => setReference(event.target.value)}
              />
              {submitted && !referenceOk ? (
                <p className="text-sm text-destructive">Enter the reference you saw.</p>
              ) : null}
            </div>
          ) : null}
          <div className="grid gap-2">
            <Label htmlFor={`note-${attempt.id}`}>Why (3 to 200 characters)</Label>
            <Textarea
              id={`note-${attempt.id}`}
              value={note}
              maxLength={200}
              aria-invalid={submitted && !noteOk}
              onChange={(event) => setNote(event.target.value)}
            />
            {submitted && !noteOk ? (
              <p className="text-sm text-destructive">Say why in a few words.</p>
            ) : null}
          </div>
          {booking && deviceId === null ? (
            <p role="alert" className="text-sm text-destructive">
              This browser cannot name a counter. Open the counter on this computer first.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="touch" className="rounded-control">
              Continue
            </Button>
            <Button
              type="button"
              variant="outline"
              size="touch"
              className="rounded-control"
              onClick={onCancel}
            >
              Cancel
            </Button>
          </div>
        </>
      )}
    </form>
  );
}
