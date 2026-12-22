'use client';
import { Link2, Unlink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { CopyGuestLink } from './copy-guest-link';
import { SectionCard } from '@/components/ui/section-card';
import { trpc } from '@/lib/trpc';
import { explainFailure } from './stay-display';

export function HotelGuestLink({
  branchId,
  id,
  reload,
  canIssue,
  hasLink,
  onRevoked,
}: {
  branchId: string;
  id: string;
  reload: () => void;
  canIssue: boolean;
  hasLink: boolean;
  onRevoked: () => void;
}) {
  const issue = trpc.hotelReservations.guestLink.useMutation({
    retry: false,
    gcTime: 0,
    onSuccess: reload,
  });
  const revoke = trpc.hotelReservations.revokeGuestLink.useMutation({
    retry: false,
    gcTime: 0,
    onSuccess: onRevoked,
  });
  const busy = issue.isPending || revoke.isPending;
  const failure = issue.error ?? revoke.error;
  return (
    <SectionCard title="Guest access">
      <div className="space-y-4 text-sm">
        <p className="text-text-muted">
          {canIssue
            ? 'Anyone with the link can view this stay and confirm or cancel an open booking. Share it only with the verified guest. Creating a new link replaces the previous one.'
            : 'You can revoke the existing guest link without changing the reservation.'}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          {canIssue && (
            <Button
              variant="outline"
              size="touch"
              disabled={busy}
              onClick={() => {
                revoke.reset();
                issue.mutate({ branchId, id });
              }}
            >
              <Link2 aria-hidden="true" />
              {issue.isPending ? 'Creating…' : 'Create guest link'}
            </Button>
          )}
          {(hasLink || issue.data) && (
            <Dialog>
              <DialogTrigger render={<Button variant="destructive" size="touch" disabled={busy} />}>
                <Unlink aria-hidden="true" />
                {revoke.isPending ? 'Revoking…' : 'Revoke guest link'}
              </DialogTrigger>
              <DialogContent>
                <DialogTitle>Revoke this guest link?</DialogTitle>
                <DialogDescription>
                  This clears the saved guest link for everyone. The reservation stays unchanged.
                </DialogDescription>
                <DialogFooter>
                  <DialogClose render={<Button variant="outline" size="touch" />}>
                    Keep link
                  </DialogClose>
                  <DialogClose
                    render={
                      <Button
                        variant="destructive"
                        size="touch"
                        disabled={busy}
                        onClick={() => {
                          issue.reset();
                          revoke.mutate({ branchId, id });
                        }}
                      />
                    }
                  >
                    Yes, revoke
                  </DialogClose>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
        </div>
        {canIssue && issue.data && (
          <>
            <CopyGuestLink
              key={issue.data.expiresAt.toString()}
              value={(issue.data.origin ?? window.location.origin) + issue.data.path}
            />
            <p className="text-text-muted">
              Expires {new Date(issue.data.expiresAt).toLocaleString()} in your time zone.
            </p>
          </>
        )}
        {failure && (
          <p role="alert" className="text-destructive">
            {explainFailure(failure)}
          </p>
        )}
      </div>
    </SectionCard>
  );
}
