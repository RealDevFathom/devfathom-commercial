'use client';

import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { trpc } from '@/lib/trpc';
import {
  afterDays,
  explainFailure,
  stayQuery,
  unitName,
  stayMoney,
  type Stay,
  type StaySelection,
} from './stay-display';

const labels = {
  confirm: 'Confirm reservation',
  confirmGroup: 'Confirm group',
  cancelGroup: 'Cancel group',
  cancel: 'Cancel reservation',
  noShow: 'Mark no-show',
  checkIn: 'Check in',
  checkOut: 'Check out',
  move: 'Move room',
  extend: 'Extend stay',
  identity: 'Record identity',
};
type Action = keyof typeof labels;

type Props = {
  stay: Stay;
  selection: StaySelection;
  businessDate: string;
  refreshing: boolean;
  complete: (message: string) => void;
};

export function StayActions({ stay, selection, businessDate, refreshing, complete }: Props) {
  const { desk, branchId, captureIdentity } = selection;
  const [action, setAction] = useState<Action | null>(null);
  const [identityError, setIdentityError] = useState('');
  const confirm = trpc.hotelReservations.confirm.useMutation();
  const confirmGroup = trpc.hotelReservations.confirmGroup.useMutation();
  const cancelGroup = trpc.hotelReservations.cancelGroup.useMutation();
  const cancel = trpc.hotelReservations.cancel.useMutation();
  const noShow = trpc.hotelReservations.noShow.useMutation();
  const checkIn = trpc.hotelFrontDesk.checkIn.useMutation();
  const checkOut = trpc.hotelFrontDesk.checkOut.useMutation();
  const move = trpc.hotelFrontDesk.move.useMutation();
  const extend = trpc.hotelFrontDesk.extend.useMutation();
  const identity = trpc.hotelFrontDesk.captureIdentity.useMutation({ gcTime: 0 });
  const mutations = {
    confirm,
    confirmGroup,
    cancelGroup,
    cancel,
    noShow,
    checkIn,
    checkOut,
    move,
    extend,
    identity,
  };
  const busy = refreshing || Object.values(mutations).some((mutation) => mutation.isPending);
  const choosing = action === 'move' || action === 'checkIn';
  const units = trpc.hotelFrontDesk.units.useQuery(
    { branchId, id: stay.id },
    { ...stayQuery, enabled: choosing }
  );
  const choices =
    units.data?.filter(
      (unit) => action !== 'move' || unit.roomId !== stay.roomId || unit.bedId !== stay.bedId
    ) ?? [];
  const available: Action[] = [];
  if (!desk && ['HOLD', 'CONFIRMED'].includes(stay.status)) {
    if (stay.status === 'HOLD') {
      if (stay.groupId) available.push('confirmGroup');
      available.push('confirm');
    }
    if (stay.status === 'CONFIRMED' && stay.arrivalDate <= businessDate) available.push('noShow');
    available.push('cancel');
    if (stay.groupId) available.push('cancelGroup');
  }
  if (desk && ['CONFIRMED', 'CHECKED_IN'].includes(stay.status)) {
    if (stay.status === 'CONFIRMED' && stay.arrivalDate === businessDate) available.push('checkIn');
    if (stay.status === 'CHECKED_IN') {
      if (
        !selection.support &&
        selection.tasks.includes('/hotel/folio') &&
        stay.departureDate >= businessDate
      )
        available.push('checkOut');
      available.push('move');
      if (!stay.slotStart) available.push('extend');
    }
    if (captureIdentity && !stay.identityCaptured) available.push('identity');
  }
  const differentDate = desk && stay.status === 'CONFIRMED' && stay.arrivalDate !== businessDate;
  const overdue = desk && stay.status === 'CHECKED_IN' && stay.departureDate < businessDate;
  if (!available.length && !differentDate) return null;
  const destructive = (item: Action) =>
    item === 'cancel' || item === 'cancelGroup' || item === 'noShow';
  const id = { branchId, id: stay.id, version: stay.version };
  const error = action && mutations[action].error;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || busy || !available.includes(action)) return;
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const reason = text('reason');
    const done = (message: string) => () => {
      setAction(null);
      complete(message);
    };
    switch (action) {
      case 'confirmGroup':
        if (stay.groupId)
          confirmGroup.mutate(
            { branchId, groupId: stay.groupId },
            { onSuccess: done('Group confirmed.') }
          );
        break;
      case 'cancelGroup':
        if (stay.groupId)
          cancelGroup.mutate(
            { branchId, groupId: stay.groupId, reason },
            { onSuccess: done('Group cancelled.') }
          );
        break;
      case 'confirm':
        confirm.mutate(id, { onSuccess: done('Reservation confirmed.') });
        break;
      case 'cancel':
        cancel.mutate(
          { ...id, reason },
          { onSuccess: done('Reservation cancelled. The room is available again.') }
        );
        break;
      case 'noShow':
        noShow.mutate({ ...id, reason }, { onSuccess: done('No-show recorded.') });
        break;
      case 'checkOut':
        checkOut.mutate(id, {
          onSuccess: done('Guest checked out. The room is ready for housekeeping.'),
        });
        break;
      case 'checkIn':
      case 'move': {
        const unit = choices.find((row) => (row.bedId ?? row.roomId) === text('unit'));
        if (!unit || units.error || units.isFetching) return;
        const assignment = { ...id, roomId: unit.roomId, bedId: unit.bedId ?? undefined };
        if (action === 'checkIn')
          checkIn.mutate(assignment, {
            onSuccess: done('Guest checked in to ' + unitName(unit) + '.'),
          });
        else
          move.mutate(
            { ...assignment, reason },
            { onSuccess: done('Guest moved to ' + unitName(unit) + '.') }
          );
        break;
      }
      case 'extend':
        extend.mutate(
          { ...id, departureDate: text('departureDate') },
          { onSuccess: done('Departure date updated.') }
        );
        break;
      case 'identity':
        setIdentityError('');
        identity.mutate(
          {
            ...id,
            documentType: text('documentType') === 'CNIC' ? 'CNIC' : 'PASSPORT',
            documentNumber: text('documentNumber'),
          },
          {
            onSuccess: done('Identity recorded.'),
            onError: (failure) => setIdentityError(explainFailure(failure)),
            onSettled: () => identity.reset(),
          }
        );
        break;
    }
  }

  return (
    <SectionCard title={desk ? 'Manage stay' : 'Manage reservation'}>
      {overdue && (
        <p className="mb-3 text-sm text-warning">Extend this overdue stay before checking out.</p>
      )}
      {differentDate && (
        <p className="mb-3 text-sm text-text-muted">
          Check-in is only available on {stay.arrivalDate}. The property business date is{' '}
          {businessDate}.
        </p>
      )}
      {desk && captureIdentity && stay.identityCaptured && (
        <p className="mb-3 text-sm text-success">Guest identity recorded.</p>
      )}
      {!action ? (
        <div className="flex flex-wrap gap-2">
          {available.map((item) => (
            <Button
              key={item}
              size="touch"
              disabled={busy}
              variant={
                destructive(item)
                  ? 'destructive'
                  : (item === 'confirm' && !stay.groupId) ||
                      item === 'confirmGroup' ||
                      item === 'checkIn' ||
                      item === 'checkOut'
                    ? 'default'
                    : 'outline'
              }
              onClick={() => {
                mutations[item].reset();
                setIdentityError('');
                setAction(item);
              }}
            >
              {labels[item]}
            </Button>
          ))}
        </div>
      ) : (
        <form onSubmit={submit} className="max-w-xl space-y-4 text-sm" aria-busy={busy}>
          <h3 className="font-medium">
            {labels[action]} · {stay.confirmationNumber}
          </h3>
          {(action === 'confirmGroup' || action === 'cancelGroup') && (
            <p>
              This applies to all {stay.groupSize} reservations in group {stay.groupCode}. Review
              each stay before continuing.
            </p>
          )}
          {action === 'confirm' && (
            <p>Confirm the held dates and booked total shown above for this guest.</p>
          )}
          {destructive(action) && (
            <p>
              This releases the stay and its room. Check the reservation number before continuing.
            </p>
          )}
          {action === 'checkOut' && (
            <p>
              Charges cover the nights stayed or the booked day-use visit. Settle the folio before
              checkout. The room will be marked for cleaning.
            </p>
          )}
          {choosing &&
            (units.isFetching ? (
              <p role="status">Checking clean rooms…</p>
            ) : units.error || !choices.length ? (
              <div>
                <p role="alert" className="text-destructive">
                  {units.error
                    ? explainFailure(units.error)
                    : 'No clean room or bed is available. Check with housekeeping and refresh.'}
                </p>
                <Button
                  size="touch"
                  className="mt-2"
                  variant="outline"
                  onClick={() => void units.refetch()}
                >
                  Refresh rooms
                </Button>
              </div>
            ) : (
              <div>
                <label className="font-medium" htmlFor="stay-unit">
                  Room or bed
                </label>
                <SelectField
                  id="stay-unit"
                  name="unit"
                  className="mt-2 min-h-11 w-full"
                  required
                  disabled={busy}
                  defaultValue={
                    choices.find((row) => row.roomId === stay.roomId && row.bedId === stay.bedId)
                      ? (stay.bedId ?? stay.roomId ?? '')
                      : ''
                  }
                >
                  <option value="" disabled>
                    Choose a clean room or bed
                  </option>
                  {choices.map((unit) => (
                    <option key={unit.bedId ?? unit.roomId} value={unit.bedId ?? unit.roomId}>
                      {unitName(unit)}
                    </option>
                  ))}
                </SelectField>
              </div>
            ))}
          {(destructive(action) || action === 'move') && (
            <label className="block font-medium">
              Reason
              <Input
                name="reason"
                required
                minLength={1}
                maxLength={300}
                disabled={busy}
                className="mt-2 h-11"
              />
            </label>
          )}
          {action === 'extend' && (
            <label className="block font-medium">
              New departure date
              <Input
                type="date"
                name="departureDate"
                required
                min={afterDays(overdue ? businessDate : stay.departureDate, 1)}
                max={afterDays(stay.departureDate, 60)}
                disabled={busy}
                className="mt-2 h-11"
              />
              <span className="mt-2 block font-normal text-text-muted">
                The property will check availability and price additional nights at the published
                rate.
              </span>
            </label>
          )}
          {action === 'identity' && (
            <>
              <p>
                Check the guest’s document before saving. The number is encrypted and cannot be
                displayed here.
              </p>
              <div>
                <label htmlFor="stay-document-type" className="font-medium">
                  Document type
                </label>
                <SelectField
                  id="stay-document-type"
                  name="documentType"
                  disabled={busy}
                  className="mt-2 min-h-11 w-full"
                  defaultValue="CNIC"
                >
                  <option value="CNIC">CNIC</option>
                  <option value="PASSPORT">Passport</option>
                </SelectField>
              </div>
              <label className="block font-medium">
                Document number
                <Input
                  name="documentNumber"
                  type="password"
                  autoComplete="off"
                  required
                  minLength={6}
                  maxLength={15}
                  disabled={busy}
                  className="mt-2 h-11"
                />
                <span className="mt-2 block font-normal text-text-muted">
                  Use 13 digits for a CNIC, or 6 to 15 letters and digits for a passport.
                </span>
              </label>
            </>
          )}
          {identityError && (
            <p role="alert" className="text-destructive">
              {identityError}
            </p>
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {explainFailure(error)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {action === 'checkOut' ? (
              <CheckoutPreview branchId={branchId} stay={stay} busy={busy} />
            ) : (
              <Button
                size="touch"
                variant={destructive(action) ? 'destructive' : 'default'}
                type="submit"
                disabled={
                  busy || (choosing && (units.isFetching || !!units.error || !choices.length))
                }
              >
                {busy
                  ? 'Saving…'
                  : action === 'cancelGroup'
                    ? 'Confirm group cancellation'
                    : action === 'cancel'
                      ? 'Confirm cancellation'
                      : action === 'noShow'
                        ? 'Confirm no-show'
                        : labels[action]}
              </Button>
            )}
            <Button
              type="button"
              size="touch"
              variant="outline"
              disabled={busy}
              onClick={() => setAction(null)}
            >
              Go back
            </Button>
          </div>
        </form>
      )}
    </SectionCard>
  );
}

function CheckoutPreview({
  branchId,
  stay,
  busy,
}: {
  branchId: string;
  stay: Stay;
  busy: boolean;
}) {
  const statement = trpc.hotelFolios.statement.useQuery(
    { branchId, reservationId: stay.id },
    stayQuery
  );
  if (statement.error)
    return (
      <div className="basis-full">
        <p role="alert" className="text-sm text-destructive">
          {explainFailure(statement.error)}
        </p>
        <Button
          size="touch"
          variant="outline"
          type="button"
          onClick={() => void statement.refetch()}
        >
          Retry statement
        </Button>
      </div>
    );
  if (!statement.data || statement.isFetching)
    return (
      <p role="status" className="basis-full">
        Checking folio and unposted charges…
      </p>
    );
  const { balanceMinor, pending, day } = statement.data;
  const unposted = pending.reduce((sum, n) => sum + BigInt(n.totalMinor), BigInt(0));
  const total = BigInt(balanceMinor) + unposted;
  return (
    <>
      <dl className="basis-full space-y-2 border-y border-border-subtle py-3 text-sm tabular-nums">
        <div className="flex flex-wrap justify-between gap-2">
          <dt>Posted balance</dt>
          <dd>{stayMoney(balanceMinor, stay.currency)}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-2">
          <dt>Unposted accommodation at {day}</dt>
          <dd>{stayMoney(unposted, stay.currency)}</dd>
        </div>
        <div className="flex flex-wrap justify-between gap-2 font-medium">
          <dt>{total < 0 ? 'Credit to return' : 'Balance at checkout'}</dt>
          <dd>{stayMoney(total < 0 ? -total : total, stay.currency)}</dd>
        </div>
      </dl>
      {total !== BigInt(0) && (
        <p className="basis-full text-sm text-text-muted">
          Open the folio to post outstanding charges and settle the balance.
        </p>
      )}
      <Button size="touch" type="submit" disabled={busy || total !== BigInt(0)}>
        {busy ? 'Saving…' : 'Check out'}
      </Button>
    </>
  );
}
