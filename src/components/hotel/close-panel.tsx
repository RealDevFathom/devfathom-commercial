'use client';
import Link from 'next/link';
import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import { Field, Outcome, line, money } from './operation-fields';
import type { HotelSelection } from './operation-page';
import { StayFailure, StayLoading, stayQuery } from './stay-display';

export function NightAudit({ branchId, support }: HotelSelection) {
  const api = trpc.hotelNightAudit;
  const query = api.preview.useQuery({ branchId }, stayQuery);
  const [confirmed, setConfirmed] = useState('');
  const refresh = () => {
    void query.refetch();
  };
  const close = api.close.useMutation({
    onSuccess: () => {
      setConfirmed('');
      refresh();
    },
  });
  if (query.error) return <StayFailure error={query.error} retry={refresh} />;
  if (!query.data) return <StayLoading label="Checking the business day" />;
  const { day, blockers, stays, noShows, recent } = query.data;
  return (
    <div className="space-y-5">
      <SectionCard
        title={'Close ' + day}
        actions={
          <StatusPill
            status={blockers.length ? 'Review needed' : 'Ready for review'}
            tone={blockers.length ? 'warning' : 'info'}
          />
        }
      >
        <div className="mb-5 grid grid-cols-2 gap-5 lg:grid-cols-3">
          <Stat label="In house" value={stays} />
          <Stat label="Expected no-shows" value={noShows.length} />
          <Stat label="Exceptions" value={blockers.length} />
        </div>
        {!!blockers.length && (
          <p role="alert" className="mb-3 text-warning">
            Check out or extend overdue stays, close day-use visits and settle unclaimed bookings
            before continuing. {blockers.join(', ')}
          </p>
        )}
        {!!noShows.length && (
          <p className="mb-3">
            The following unclaimed bookings will be marked as no-shows. {noShows.join(', ')}
          </p>
        )}
        <Link
          className="underline"
          href={'/hotel/front-desk?branchId=' + encodeURIComponent(branchId)}
        >
          Review the front desk
        </Link>
        <div className="mt-5 space-y-4 border-t border-border-default pt-4">
          <p className="text-sm text-text-muted">
            Closing posts outstanding accommodation charges, saves a permanent financial snapshot
            and advances the date by one day. Later corrections appear on the new day.
          </p>
          <label className="flex min-h-11 items-center gap-3">
            <input
              type="checkbox"
              className="size-5"
              disabled={!!blockers.length || close.isPending || support}
              checked={confirmed === day}
              onChange={(e) => setConfirmed(e.target.checked ? day : '')}
            />
            I have checked the arrivals and departures for {day}.
          </label>
          <div className="flex flex-wrap gap-3">
            <Button
              variant="destructive"
              size="touch"
              disabled={
                confirmed !== day ||
                !!blockers.length ||
                close.isPending ||
                query.isFetching ||
                support
              }
              onClick={() => close.mutate({ branchId, day })}
            >
              {close.isPending ? 'Closing…' : close.error ? 'Retry close' : 'Close business day'}
            </Button>
            <Button size="touch" variant="outline" disabled={close.isPending} onClick={refresh}>
              Refresh checks
            </Button>
          </div>
          <Outcome mutation={close} message={'Closed ' + close.data?.day + '.'} />
        </div>
      </SectionCard>
      <SectionCard title="Recent closes">
        {!recent.length && <p>No day has been closed yet.</p>}
        {recent.map((r) => (
          <div className={line} key={r.id}>
            <strong>{r.businessDate.toISOString().slice(0, 10)}</strong>
            <span>Recorded {r.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC</span>
            <StatusPill status="Closed" tone="success" />
          </div>
        ))}
      </SectionCard>
    </div>
  );
}
export function HotelReports({ branchId, day }: HotelSelection) {
  const query = trpc.hotelReports.daily.useQuery({ branchId, day }, stayQuery);
  const picker = (
    <form className="flex flex-wrap items-end gap-3 print:hidden">
      <input type="hidden" name="branchId" value={branchId} />
      <Field
        type="date"
        label="Business date"
        name="day"
        defaultValue={query.data?.day ?? day}
        key={query.data?.day ?? day}
      />
      <Button type="submit" size="touch">
        View day
      </Button>
      <Button
        type="button"
        variant="outline"
        size="touch"
        disabled={!query.data || !!query.error}
        onClick={() => window.print()}
      >
        Print report
      </Button>
    </form>
  );
  if (query.error)
    return (
      <div className="space-y-4">
        {picker}
        <StayFailure error={query.error} retry={() => void query.refetch()} />
      </div>
    );
  if (!query.data) return <StayLoading label="Daily results" />;
  const { summary: s, currency, closed, forecast } = query.data;
  const figure = (v: string | null) => (v === null ? '—' : money(v, currency));
  const rows = [
    ['Net revenue', s.netMinor],
    ['Taxes and levies', s.taxMinor],
    ['Payments received', s.collectionsMinor],
    ['Refunds', s.refundsMinor],
    ['Net cash', s.cashMinor],
    ['Outstanding bills', s.receivablesMinor],
    ['Guest credit', s.guestCreditMinor],
  ];
  return (
    <div data-report-print="" className="space-y-5">
      {picker}
      <SectionCard
        title={s.day}
        actions={<StatusPill status={closed ? 'Closed' : 'Live'} tone="info" />}
      >
        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
          <Stat
            label="Occupancy"
            value={s.occupancyPct === null ? '—' : s.occupancyPct + '%'}
            sub={s.occupied + ' of ' + s.capacity + ' sellable units'}
          />
          <Stat label="Average daily rate" valueClassName="text-xl" value={figure(s.adrMinor)} />
          <Stat
            label="Revenue per available unit"
            valueClassName="text-xl"
            value={figure(s.revParMinor)}
          />
          <Stat label="No-shows" value={s.noShows} sub={s.cancellations + ' cancelled arrivals'} />
        </div>
      </SectionCard>
      <div className="grid gap-5 lg:grid-cols-2 print:block print:space-y-5">
        <SectionCard title="Daily reconciliation">
          {rows.map(([k, v]) => (
            <div className={line} key={k}>
              {k}
              <strong className="tabular-nums">{figure(v)}</strong>
            </div>
          ))}
        </SectionCard>
        <SectionCard title="Revenue by department">
          {Object.entries(s.departments).map(([k, v]) => (
            <div key={k} className={line}>
              <span className="capitalize">{k.toLowerCase().replaceAll('_', ' ')}</span>
              <strong className="tabular-nums">{figure(v)}</strong>
            </div>
          ))}
          {!Object.keys(s.departments).length && <p>No charges posted.</p>}
        </SectionCard>
        {s.events && (
          <SectionCard title="Banquets and events" eyebrow="Included in daily reconciliation">
            <div className={line}>
              Completed events<strong>{s.events.eventCount}</strong>
            </div>
            <div className={line}>
              Attendance<strong>{s.events.attendance}</strong>
            </div>
            <div className={line}>
              Event revenue<strong>{figure(s.events.netMinor)}</strong>
            </div>
            <div className={line}>
              Payments received<strong>{figure(s.events.collectionsMinor)}</strong>
            </div>
          </SectionCard>
        )}
        <SectionCard title="Bookings by arrival source">
          {s.arrivalsBySource.map((r) => (
            <div key={r.source} className={line}>
              <span className="capitalize">{r.source.toLowerCase().replaceAll('_', ' ')}</span>
              <strong>{r.count}</strong>
            </div>
          ))}
          {!s.arrivalsBySource.length && <p>No bookings for this date.</p>}
        </SectionCard>
        <SectionCard title="Upcoming confirmed arrivals" eyebrow="Live forecast">
          {forecast.map((r) => (
            <div className={line} key={r.arrivalDate.toISOString()}>
              {r.arrivalDate.toISOString().slice(0, 10)}
              <strong>{r._count}</strong>
            </div>
          ))}
          {!forecast.length && <p>No upcoming arrivals.</p>}
        </SectionCard>
      </div>
    </div>
  );
}
