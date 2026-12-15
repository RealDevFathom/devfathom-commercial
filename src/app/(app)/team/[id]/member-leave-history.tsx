'use client';

import { useId, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { Calendar, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select-field';
import { StatusPill } from '@/components/ui/status-pill';
import { trpc } from '@/lib/trpc';
import type { AppRouter } from '@/server/routers/_app';
import type { inferRouterOutputs } from '@trpc/server';

type Member = NonNullable<inferRouterOutputs<AppRouter>['team']['getById']>;
type LeaveRequest = NonNullable<Member['leaveRequests']>[number];
type LeaveType = LeaveRequest['type'];

const leaveTypes: Record<LeaveType, string> = {
  VACATION: 'Vacation',
  SICK: 'Sick leave',
  REMOTE: 'Remote work',
};

const startDateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});
const endDateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

function leaveDates(leave: LeaveRequest) {
  // Date inputs are sent to the existing API as UTC calendar dates, as in HR.
  return `${startDateFormat.format(new Date(leave.startDate))} – ${endDateFormat.format(new Date(leave.endDate))}`;
}

export function MemberLeaveHistory({
  requests,
  selfId,
}: {
  requests: LeaveRequest[];
  selfId?: string;
}) {
  const requestButton = useRef<HTMLButtonElement>(null);
  const [feedback, setFeedback] = useState('');
  const utils = trpc.useUtils();

  if (!selfId && requests.length === 0) return null;

  function complete(message: string) {
    if (!selfId) return;
    setFeedback(message);
    void utils.team.getById.invalidate({ id: selfId });
    void utils.team.getLeaveRequests.invalidate();
    void utils.team.getHrOverview.invalidate();
  }

  return (
    <Card className="border-border/60">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 pb-2">
        <CardTitle className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-muted">
            <Calendar className="h-3.5 w-3.5 text-text-muted" aria-hidden />
          </span>
          <h2>Leave History</h2>
        </CardTitle>
        {selfId && (
          <RequestLeaveDialog
            buttonRef={requestButton}
            onComplete={() => complete('Leave request submitted.')}
          />
        )}
      </CardHeader>
      <CardContent>
        {selfId && (
          <div role="status" className={feedback ? 'mb-2 text-sm text-success' : 'sr-only'}>
            {feedback}
          </div>
        )}
        {requests.length === 0 ? (
          <p className="text-sm text-text-muted">You haven&apos;t requested leave yet.</p>
        ) : (
          <ul className="divide-y divide-border/60">
            {requests.map((leave) => (
              <li key={leave.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-sm font-medium text-foreground">{leaveTypes[leave.type]}</p>
                  <p className="wrap-break-word text-xs text-text-muted">
                    {leaveDates(leave)}
                    {leave.reason ? ` · ${leave.reason}` : ''}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill
                    status={leave.status}
                    label={leave.status[0] + leave.status.slice(1).toLowerCase()}
                  />
                  {selfId && leave.status === 'PENDING' && (
                    <WithdrawLeaveDialog
                      leave={leave}
                      fallbackFocus={requestButton}
                      onComplete={() => complete('Leave request withdrawn.')}
                    />
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function RequestLeaveDialog({
  buttonRef,
  onComplete,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  onComplete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const [type, setType] = useState<LeaveType>('VACATION');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const create = trpc.team.createLeaveRequest.useMutation();
  const reversedDates = !!startDate && !!endDate && endDate < startDate;
  const errorId = `${id}-error`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!startDate || !endDate || reversedDates || create.isPending) return;
    setError('');
    try {
      await create.mutateAsync({
        type,
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        reason: reason.trim() || undefined,
      });
      setOpen(false);
      onComplete();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not submit your leave request.');
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (create.isPending) return;
        if (nextOpen) {
          setType('VACATION');
          setStartDate('');
          setEndDate('');
          setReason('');
          setError('');
        }
        setOpen(nextOpen);
      }}
    >
      <DialogTrigger ref={buttonRef} render={<Button size="touch" />}>
        <Plus aria-hidden /> Request leave
      </DialogTrigger>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md"
        showCloseButton={!create.isPending}
      >
        <DialogHeader>
          <DialogTitle>Request leave</DialogTitle>
          <DialogDescription>Send a request for your own leave for review.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <label className="grid gap-1 font-medium" htmlFor={`${id}-type`}>
            Leave type
            <SelectField
              id={`${id}-type`}
              className="h-11 w-full"
              value={type}
              disabled={create.isPending}
              onChange={(event) => setType(event.target.value as LeaveType)}
            >
              {Object.entries(leaveTypes).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </SelectField>
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 font-medium">
              Start date
              <Input
                type="date"
                className="h-11 rounded-control"
                value={startDate}
                onChange={(event) => setStartDate(event.target.value)}
                disabled={create.isPending}
                required
              />
            </label>
            <label className="grid gap-1 font-medium">
              End date
              <Input
                type="date"
                className="h-11 rounded-control"
                value={endDate}
                onChange={(event) => setEndDate(event.target.value)}
                aria-invalid={reversedDates || undefined}
                aria-describedby={reversedDates ? errorId : undefined}
                disabled={create.isPending}
                required
              />
            </label>
          </div>
          <label className="grid gap-1 font-medium">
            Reason (optional)
            <Input
              className="h-11 rounded-control"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              disabled={create.isPending}
            />
          </label>
          {(reversedDates || error) && (
            <p id={errorId} role="alert" className="text-sm text-destructive">
              {reversedDates ? 'End date must be on or after the start date.' : error}
            </p>
          )}
          <DialogFooter>
            <DialogClose
              render={<Button variant="outline" size="touch" />}
              disabled={create.isPending}
            >
              Cancel
            </DialogClose>
            <Button
              type="submit"
              size="touch"
              disabled={!startDate || !endDate || reversedDates || create.isPending}
            >
              {create.isPending ? 'Submitting…' : 'Submit request'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function WithdrawLeaveDialog({
  leave,
  fallbackFocus,
  onComplete,
}: {
  leave: LeaveRequest;
  fallbackFocus: RefObject<HTMLButtonElement | null>;
  onComplete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const cancelButton = useRef<HTMLButtonElement>(null);
  const withdrawn = useRef(false);
  const cancel = trpc.team.cancelLeaveRequest.useMutation();

  async function withdraw() {
    setError('');
    try {
      await cancel.mutateAsync({ id: leave.id });
      withdrawn.current = true;
      setOpen(false);
      onComplete();
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : 'Could not withdraw your leave request.'
      );
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (cancel.isPending) return;
        setOpen(nextOpen);
        if (nextOpen) setError('');
      }}
    >
      <DialogTrigger render={<Button variant="outline" size="touch" />}>Withdraw</DialogTrigger>
      <DialogContent
        initialFocus={cancelButton}
        finalFocus={() => (withdrawn.current ? fallbackFocus.current : true)}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>Withdraw leave request?</DialogTitle>
          <DialogDescription>
            Your {leaveTypes[leave.type].toLowerCase()} request for {leaveDates(leave)} will be
            removed from the queue.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose
            ref={cancelButton}
            render={<Button variant="outline" size="touch" />}
            disabled={cancel.isPending}
          >
            Keep request
          </DialogClose>
          <Button variant="destructive" size="touch" onClick={withdraw} disabled={cancel.isPending}>
            {cancel.isPending ? 'Withdrawing…' : 'Withdraw request'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
