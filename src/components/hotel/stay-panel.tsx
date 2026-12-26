'use client';

import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import { AvailabilityGrid } from './availability-grid';
import { Waitlist } from './waitlist';
import { ReservationForm } from './reservation-form';
import { StayActions } from './stay-actions';
import { HotelGuestLink } from './guest-link';
import {
  StayDates,
  StayFailure,
  StayLoading,
  StayStatus,
  stayLink,
  stayMoney,
  stayQuery,
  unitName,
  type StaySelection,
  type Stay,
} from './stay-display';

type PanelProps = {
  selection: StaySelection;
  creating: boolean;
  id: string;
  availability?: boolean;
  initial?: { arrival: string; departure?: string; roomTypeId: string; group: string };
};

export function StayPanel({ selection, creating, id, availability, initial }: PanelProps) {
  const { data: session, status } = useSession();
  if (status === 'loading') return <StayLoading label="Checking access" />;
  if (
    session?.user.id !== selection.userId ||
    session.user.organizationId !== selection.organizationId
  ) {
    return (
      <SectionCard title="Session changed">
        <a href="/dashboard" className={buttonVariants({ size: 'touch' })}>
          Return to your dashboard
        </a>
      </SectionCard>
    );
  }
  if (availability) return <AvailabilityGrid branchId={selection.branchId} />;
  return creating ? (
    <ReservationForm selection={selection} initial={initial} />
  ) : (
    <StayBoard selection={selection} id={id} initial={initial} />
  );
}

function StayBoard({ selection, id, initial }: Pick<PanelProps, 'selection' | 'id' | 'initial'>) {
  const { desk, branchId } = selection;
  const [filters, setFilters] = useState<{ query?: string; date?: string }>({
    query: initial?.group || undefined,
  });
  const [notice, setNotice] = useState('');
  const [statement, setStatement] = useState(false);
  const input = { branchId, ...(id ? { id } : filters) };
  const reservations = trpc.hotelReservations.list.useQuery(input, {
    ...stayQuery,
    enabled: !desk,
  });
  const board = trpc.hotelFrontDesk.board.useQuery(input, { ...stayQuery, enabled: desk });
  const view = desk ? board : reservations;
  const reload = () => void view.refetch();
  const data = !view.error && view.data;
  const stay = data && data.reservations.find((r) => r.id === id);
  const canIssueLink = Boolean(
    selection.guestLinks && stay && ['HOLD', 'CONFIRMED', 'CHECKED_IN'].includes(stay.status)
  );
  if (statement && stay && stay.tenancy && !desk && !selection.support) {
    return (
      <section data-report-print="" className="space-y-4">
        <SectionCard
          eyebrow={stay.tenancy.property}
          title="Tenancy statement"
          actions={<StayStatus status={stay.status} />}
        >
          <p className="text-sm text-text-muted">
            {stay.confirmationNumber} · Issued on {data.businessDate}
          </p>
          <dl className="my-5 grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="eyebrow">Primary guest</dt>
              <dd className="break-words">
                {stay.firstName} {stay.lastName}
              </dd>
            </div>
            <div>
              <dt className="eyebrow">Accommodation</dt>
              <dd>
                {unitName(stay)} · {stay.roomTypeName}
              </dd>
            </div>
            <div>
              <dt className="eyebrow">Booked dates</dt>
              <dd>
                <StayDates stay={stay} />
              </dd>
            </div>
            <div>
              <dt className="eyebrow">Booked total</dt>
              <dd>{stayMoney(stay.totalMinor, stay.currency)}</dd>
            </div>
          </dl>
          <h3 className="font-semibold">Booked periods and extensions</h3>
          <ul className="divide-y divide-border-subtle">
            {stay.tenancy.segments.map((segment) => (
              <li key={segment.from} className="flex flex-wrap justify-between gap-2 py-3 text-sm">
                <span>
                  {segment.from} – {segment.to} · {segment.rate}
                </span>
                <span className="tabular-nums">{stayMoney(segment.totalMinor, stay.currency)}</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-sm text-text-muted">
            This statement records the accommodation booking. See the folio for actual charges,
            additional services and payments.
          </p>
          <div className="mt-5 flex flex-wrap gap-2 print:hidden">
            <Button size="touch" onClick={() => window.print()} disabled={view.isFetching}>
              Print statement
            </Button>
            <Button size="touch" variant="outline" onClick={() => setStatement(false)}>
              Back to booking
            </Button>
          </div>
        </SectionCard>
      </section>
    );
  }
  const path = desk ? '/hotel/front-desk' : '/hotel/reservations';
  return (
    <div className="space-y-4">
      {!id && (
        <SectionCard title={desk ? 'Find a stay' : 'Find a reservation'}>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              const values = new FormData(event.currentTarget);
              const query = String(values.get('query')).trim() || undefined;
              const date = String(values.get('date')) || undefined;
              if (filters.query === query && filters.date === date) reload();
              else setFilters({ query, date });
            }}
            onReset={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              for (const input of form.querySelectorAll('input')) input.value = '';
              setFilters({});
            }}
          >
            <label className="min-w-0 flex-1 basis-64 text-sm font-medium">
              {selection.tasks.includes('/hotel/reservations')
                ? 'Guest name, room or confirmation number'
                : 'Room or confirmation number'}
              <Input
                type="search"
                name="query"
                defaultValue={initial?.group}
                maxLength={120}
                className="mt-2 h-11"
              />
            </label>
            <label className="min-w-0 flex-auto basis-48 text-sm font-medium">
              Stay date
              <Input type="date" name="date" className="mt-2 h-11" />
            </label>
            <Button size="touch" variant="outline" type="submit" disabled={view.isFetching}>
              Search
            </Button>
            <Button size="touch" variant="ghost" type="reset">
              Clear
            </Button>
          </form>
        </SectionCard>
      )}
      {notice && (
        <p role="status" className="text-sm font-medium text-success">
          {notice}
        </p>
      )}
      {view.error ? (
        <StayFailure error={view.error} retry={reload} />
      ) : !data ? (
        <StayLoading label={desk ? 'Front desk' : 'Reservations'} />
      ) : id ? (
        stay ? (
          <>
            <StayDetails
              stay={stay}
              timezone={data.timezone}
              selection={selection}
              refreshing={view.isFetching}
              reload={reload}
            />
            {stay.tenancy && !desk && !selection.support && (
              <Button size="touch" variant="outline" onClick={() => setStatement(true)}>
                View tenancy statement
              </Button>
            )}
            <StayActions
              key={stay.id + ':' + stay.version}
              stay={stay}
              selection={selection}
              businessDate={data.businessDate}
              refreshing={view.isFetching}
              complete={(message) => {
                setNotice(message);
                reload();
              }}
            />
            {!desk && !selection.support && (canIssueLink || stay.hasGuestLink) && (
              <HotelGuestLink
                reload={() => {
                  setNotice('');
                  reload();
                }}
                key={stay.id}
                branchId={branchId}
                id={stay.id}
                canIssue={canIssueLink}
                hasLink={stay.hasGuestLink}
                onRevoked={() => {
                  setNotice('Guest link revoked.');
                  reload();
                }}
              />
            )}
          </>
        ) : (
          <SectionCard title="Reservation unavailable">
            <p className="text-sm text-text-muted">
              Return to the list and check the property and confirmation number.
            </p>
          </SectionCard>
        )
      ) : (
        <>
          <section aria-label="Displayed stays" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {(
              [
                ['Shown', data.reservations.length],
                [
                  'Arriving',
                  data.reservations.filter(
                    (s) => s.status === 'CONFIRMED' && s.arrivalDate === data.businessDate
                  ).length,
                ],
                ['In house', data.reservations.filter((s) => s.status === 'CHECKED_IN').length],
                [
                  'Departing',
                  data.reservations.filter(
                    (s) =>
                      s.status === 'CHECKED_IN' &&
                      (s.slotStart ? s.arrivalDate : s.departureDate) === data.businessDate
                  ).length,
                ],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="studio-kpi-card bg-card p-4">
                <Stat
                  label={label}
                  value={value}
                  sub={
                    label === 'Arriving' || label === 'Departing' ? data.businessDate : undefined
                  }
                />
              </div>
            ))}
          </section>
          <SectionCard
            title={desk && !filters.date ? 'Confirmed and in house' : 'Reservations'}
            eyebrow={'Business date · ' + data.businessDate}
            actions={
              <Button size="touch" variant="outline" onClick={reload} disabled={view.isFetching}>
                {view.isFetching ? 'Refreshing…' : 'Refresh'}
              </Button>
            }
          >
            {data.reservations.length === 0 ? (
              <p className="text-sm text-text-muted">
                {filters.query || filters.date
                  ? 'No matching stays. Clear your filters to see the full list.'
                  : desk
                    ? 'No confirmed or in-house stays. Confirm a reservation before checking in a guest.'
                    : 'No reservations yet. Start a new reservation to check availability.'}
              </p>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {data.reservations.map((row) => (
                  <li key={row.id}>
                    <Link
                      href={stayLink(path, branchId, row.id)}
                      className="grid items-center gap-3 rounded-control py-4 text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-2 xl:grid-cols-[1fr_1fr_1fr_auto]"
                    >
                      <div className="min-w-0 break-words">
                        <div className="font-medium text-text-strong">
                          {row.firstName} {row.lastName}
                        </div>
                        <div className="font-mono text-xs text-text-muted">
                          {row.confirmationNumber}
                          {row.groupCode ? ' · Group ' + row.groupCode : ''}
                        </div>
                      </div>
                      <StayDates stay={row} />
                      <div className="min-w-0 break-words">
                        {unitName(row)}
                        <div className="text-xs text-text-muted">{row.roomTypeName}</div>
                      </div>
                      <StayStatus status={row.status} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            {data.reservations.length === 100 && (
              <p className="mt-3 text-sm text-text-muted">
                Showing the first 100 matches. Search by date or confirmation number to narrow the
                list.
              </p>
            )}
          </SectionCard>
          {!desk && <Waitlist branchId={branchId} />}
        </>
      )}
    </div>
  );
}

function StayDetails({
  stay,
  timezone,
  selection,
  reload,
  refreshing,
}: {
  stay: Stay;
  timezone: string;
  selection: StaySelection;
  reload: () => void;
  refreshing: boolean;
}) {
  const { desk, branchId, tasks } = selection;
  const labels = { WALK_IN: 'Walk-in', PHONE: 'Phone', EMAIL: 'Email', DIRECT: 'Direct' };
  return (
    <SectionCard
      eyebrow={stay.confirmationNumber}
      title={
        <span className="break-words">
          {stay.firstName} {stay.lastName}
        </span>
      }
      actions={<StayStatus status={stay.status} />}
    >
      <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt className="eyebrow">Stay</dt>
          <dd>
            <StayDates stay={stay} />
          </dd>
        </div>
        <div>
          <dt className="eyebrow">
            {stay.inventoryKind === 'UNIT'
              ? 'Unit'
              : stay.inventoryKind === 'BED'
                ? 'Dorm and bed'
                : 'Room'}
          </dt>
          <dd className="break-words">
            {unitName(stay)} · {stay.roomTypeName}
          </dd>
        </div>
        <div>
          <dt className="eyebrow">Guests</dt>
          <dd>
            {stay.adults} {stay.adults === 1 ? 'adult' : 'adults'} · {stay.children}{' '}
            {stay.children === 1 ? 'child' : 'children'}
          </dd>
        </div>
        <div>
          <dt className="eyebrow">Rate plan</dt>
          <dd className="break-words">
            {stay.ratePlanName}
            {stay.billingCycle === 'MONTHLY'
              ? ' · Monthly, prorated'
              : stay.billingCycle === 'WEEKLY'
                ? ' · Weekly, prorated'
                : ''}
          </dd>
        </div>
        <div>
          <dt className="eyebrow">Booked total</dt>
          <dd className="tabular-nums">{stayMoney(stay.totalMinor, stay.currency)}</dd>
        </div>
        <div>
          <dt className="eyebrow">Booked by</dt>
          <dd>{labels[stay.source as keyof typeof labels] ?? 'Other'}</dd>
        </div>
        {stay.groupCode && (
          <div>
            <dt className="eyebrow">Group · {stay.groupSize} reservations</dt>
            <dd>
              {tasks.includes('/hotel/reservations') ? (
                <Link
                  className="underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring"
                  href={
                    stayLink('/hotel/reservations', branchId) +
                    '&group=' +
                    encodeURIComponent(stay.groupCode)
                  }
                >
                  View group {stay.groupCode}
                </Link>
              ) : (
                stay.groupCode
              )}
            </dd>
          </div>
        )}
        {stay.mealPlanName && (
          <div>
            <dt className="eyebrow">Meals</dt>
            <dd>
              {stay.mealPlanName} · {stay.mealCount} included
            </dd>
          </div>
        )}
        {stay.specialRequests && (
          <div className="sm:col-span-2">
            <dt className="eyebrow">Special requests</dt>
            <dd className="whitespace-pre-wrap break-words">{stay.specialRequests}</dd>
          </div>
        )}
        {stay.status === 'HOLD' && stay.holdExpiresAt && (
          <div>
            <dt className="eyebrow">Hold expires</dt>
            <dd className="tabular-nums">
              {new Date(stay.holdExpiresAt).toLocaleString('en-GB', {
                dateStyle: 'medium',
                timeStyle: 'short',
                timeZone: timezone,
              })}{' '}
              · {timezone}
            </dd>
          </div>
        )}
      </dl>
      <div className="mt-5 flex flex-wrap gap-2 border-t border-border-subtle pt-4">
        {tasks.includes('/hotel/folio') && (
          <Link
            href={stayLink('/hotel/folio', branchId, stay.id)}
            className={buttonVariants({ variant: 'outline', size: 'touch' })}
          >
            Open folio
          </Link>
        )}
        {desk && tasks.includes('/hotel/reservations') && (
          <Link
            href={stayLink('/hotel/reservations', branchId, stay.id)}
            className={buttonVariants({ variant: 'outline', size: 'touch' })}
          >
            Open reservation
          </Link>
        )}
        {!desk &&
          tasks.includes('/hotel/front-desk') &&
          ['CONFIRMED', 'CHECKED_IN'].includes(stay.status) && (
            <Link
              href={stayLink('/hotel/front-desk', branchId, stay.id)}
              className={buttonVariants({ size: 'touch' })}
            >
              Open front desk
            </Link>
          )}
        <Button variant="ghost" size="touch" disabled={refreshing} onClick={reload}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
    </SectionCard>
  );
}
