'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { trpc } from '@/lib/trpc';
import { explainFailure, stayLink, stayQuery } from './stay-display';

export function Waitlist({ branchId }: { branchId: string }) {
  const router = useRouter();
  const queue = trpc.hotelReservations.waitlistQueue.useQuery({ branchId }, stayQuery);
  const promote = trpc.hotelReservations.promoteWaitlist.useMutation();
  const cancel = trpc.hotelReservations.cancelWaitlist.useMutation();
  const [removing, setRemoving] = useState('');
  const [notice, setNotice] = useState('');
  const busy = queue.isFetching || promote.isPending || promote.isSuccess || cancel.isPending;
  return (
    <SectionCard
      id="waitlist"
      title="Waitlist"
      actions={
        <Button size="touch" variant="outline" disabled={busy} onClick={() => void queue.refetch()}>
          Refresh waitlist
        </Button>
      }
    >
      {notice && (
        <p role="status" className="text-sm text-success">
          {notice}
        </p>
      )}
      {queue.error ? (
        <p role="alert" className="text-sm text-destructive">
          {explainFailure(queue.error)}
        </p>
      ) : !queue.data ? (
        <p role="status" className="text-sm text-text-muted">
          Loading waitlist…
        </p>
      ) : !queue.data.length ? (
        <p className="text-sm text-text-muted">
          No guests waiting. You can add one when a stay is sold out.
        </p>
      ) : (
        <>
          <p className="mb-3 text-sm text-text-muted">
            Requests are listed oldest first. Check again to place a 15-minute hold at the current
            rate. Review the price before confirmation.
          </p>
          <ul className="divide-y divide-border-subtle">
            {queue.data.map((entry) => (
              <li key={entry.id} className="space-y-3 py-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="min-w-0 break-words">
                    <p className="font-medium">
                      {entry.firstName} {entry.lastName}
                    </p>
                    <p>
                      {entry.quantity} × {entry.roomTypeName} · {entry.ratePlanName}
                    </p>
                    <p className="tabular-nums text-text-muted">
                      {entry.arrivalDate}
                      {entry.slotStart
                        ? ' · ' + entry.slotStart + ' – ' + entry.slotEnd
                        : ' – ' + entry.departureDate}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="touch"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setNotice('');
                        setRemoving('');
                        promote.mutate(
                          { branchId, id: entry.id },
                          {
                            onSuccess: (result) =>
                              router.push(stayLink('/hotel/reservations', branchId, result.id)),
                          }
                        );
                      }}
                    >
                      Check and hold
                    </Button>
                    <Button
                      size="touch"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => {
                        setRemoving(entry.id);
                        cancel.reset();
                        setNotice('');
                      }}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
                {promote.error && promote.variables?.id === entry.id && (
                  <p role="alert" className="text-destructive">
                    {explainFailure(promote.error)}
                  </p>
                )}
                {removing === entry.id && (
                  <form
                    className="flex flex-wrap items-end gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const reason = String(new FormData(event.currentTarget).get('reason')).trim();
                      cancel.mutate(
                        { branchId, id: entry.id, reason },
                        {
                          onSuccess: () => {
                            setNotice('Request removed from the waitlist.');
                            setRemoving('');
                            void queue.refetch();
                          },
                        }
                      );
                    }}
                  >
                    <label className="min-w-0 flex-1 basis-52 font-medium">
                      Reason for removal
                      <Input
                        name="reason"
                        className="mt-2 h-11"
                        maxLength={300}
                        required
                        disabled={busy}
                      />
                    </label>
                    <Button size="touch" type="submit" variant="destructive" disabled={busy}>
                      Confirm removal
                    </Button>
                    <Button
                      size="touch"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setRemoving('')}
                    >
                      Keep request
                    </Button>
                    {cancel.error && (
                      <p role="alert" className="basis-full text-destructive">
                        {explainFailure(cancel.error)}
                      </p>
                    )}
                  </form>
                )}
              </li>
            ))}
          </ul>
          {queue.data.length === 100 && (
            <p className="text-sm text-text-muted">Showing the oldest 100 requests.</p>
          )}
        </>
      )}
    </SectionCard>
  );
}
