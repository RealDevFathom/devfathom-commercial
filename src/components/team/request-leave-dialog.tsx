'use client';

import { useId, useRef, useEffect, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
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
import { trpc } from '@/lib/trpc';
import type { AppRouter } from '@/server/routers/_app';
import type { inferRouterOutputs } from '@trpc/server';

type Member = NonNullable<inferRouterOutputs<AppRouter>['team']['getById']>;
type LeaveRequest = NonNullable<Member['leaveRequests']>[number];
type LeaveType = LeaveRequest['type'];

export const leaveTypes: Record<LeaveType, string> = {
  VACATION: 'Vacation',
  SICK: 'Sick leave',
  REMOTE: 'Remote work',
};

export function RequestLeaveDialog({
  buttonRef,
  onComplete,
}: {
  buttonRef?: RefObject<HTMLButtonElement | null>;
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

  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!startDate || !endDate || create.isPending) return;
    if (reversedDates) {
      setError('End date must be on or after the start date.');
      errorRef.current?.focus();
      return;
    }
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
                aria-describedby={error ? errorId : undefined}
                onChange={(event) => {
                  setStartDate(event.target.value);
                  setError('');
                }}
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
                onChange={(event) => {
                  setEndDate(event.target.value);
                  setError('');
                }}
                aria-invalid={(!!error && reversedDates) || undefined}
                aria-describedby={error ? errorId : undefined}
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
          {error && (
            <p
              id={errorId}
              role="alert"
              tabIndex={-1}
              ref={errorRef}
              className="text-sm text-destructive"
            >
              {error}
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
              disabled={!startDate || !endDate || create.isPending}
            >
              {create.isPending ? 'Submitting…' : 'Submit request'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
