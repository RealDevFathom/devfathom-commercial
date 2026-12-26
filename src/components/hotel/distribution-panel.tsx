'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Button, buttonVariants } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  Field,
  Choice,
  Outcome,
  amount,
  fields,
  line,
  money,
  moneyInput,
} from './operation-fields';
import type { HotelSelection } from './operation-page';
import { StayLoading, StayFailure, stayQuery, afterDays } from './stay-display';

function DirectBooking({ branchId, support }: HotelSelection) {
  const query = trpc.hotelReservations.directBooking.useQuery({ branchId }, stayQuery);
  const save = trpc.hotelReservations.setDirectBooking.useMutation({
    onSuccess: () => {
      void query.refetch();
    },
  });
  const [copy, setCopy] = useState('');
  if (query.error) return <StayFailure error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <StayLoading label="Direct booking" />;
  const data = query.data;
  const path = '/book/' + encodeURIComponent(data.slug);
  return (
    <SectionCard title="Direct booking" eyebrow={data.enabled ? 'Published' : 'Private'}>
      <form
        key={JSON.stringify([data.enabled, data.ratePlanIds])}
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          save.mutate({
            branchId,
            enabled: form.has('publish'),
            ratePlanIds: form.getAll('rates').map(String),
          });
        }}
      >
        <fieldset disabled={support || save.isPending} className="min-w-0 space-y-3">
          <legend className="text-sm text-text-muted">
            Choose the rates guests can book on your website.
          </legend>
          {data.rates.length === 0 && <p>Publish a rate plan first.</p>}
          {data.rates.map((rate) => (
            <label className="flex min-h-11 items-center gap-3" key={rate.id}>
              <input
                type="checkbox"
                className="size-5 shrink-0"
                name="rates"
                value={rate.id}
                defaultChecked={data.ratePlanIds.includes(rate.id)}
              />
              {rate.roomTypeName} · {rate.name}
            </label>
          ))}
          <label className="flex min-h-11 items-center gap-3 border-t border-border-subtle pt-3">
            <input
              className="size-5"
              type="checkbox"
              name="publish"
              defaultChecked={data.enabled}
            />
            Accept direct bookings
          </label>
          <Button size="touch" type="submit">
            Save publication
          </Button>
        </fieldset>
        <Outcome mutation={save} />
      </form>
      {data.enabled && (
        <div className={line}>
          <Link className="break-all underline" href={path}>
            {path}
          </Link>
          <Button
            size="touch"
            variant="outline"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText((data.origin ?? location.origin) + path);
                setCopy('Copied');
              } catch {
                setCopy('Copy the link above.');
              }
            }}
          >
            Copy booking URL
          </Button>
          <span role="status">{copy}</span>
        </div>
      )}
    </SectionCard>
  );
}

const commissionPattern = new RegExp('^' + moneyInput.pattern + '$');

export function Accounts(props: HotelSelection & { channel?: boolean }) {
  const { branchId, channel, support } = props;
  const api = channel ? trpc.hotelChannels : trpc.hotelAgents;
  const query = api.list.useQuery({ branchId }, stayQuery);
  const onSuccess = () => {
    void query.refetch();
  };
  const [commissionError, setCommissionError] = useState(false);
  const commissionHint = useId();
  const register = api.register.useMutation({ onSuccess });
  const refer = api.refer.useMutation({ onSuccess });
  const [confirm, setConfirm] = useState('');
  const disable = api.deactivate.useMutation({
    onSuccess: () => {
      setConfirm('');
      if (!refer.isPending) refer.reset();
      if (!register.isPending) register.reset();
      onSuccess();
    },
  });
  if (query.error) return <StayFailure error={query.error} retry={onSuccess} />;
  if (!query.data) return <StayLoading label="Accounts" />;
  const { stock, day, partners, referrals } = query.data;
  const active = partners.filter((p) => p.active);
  return (
    <div className="space-y-5">
      {channel && (
        <>
          <DirectBooking {...props} />
          <SectionCard title={'Distribution snapshot · ' + day} eyebrow="Channel sandbox">
            <p className="text-sm text-text-muted">
              Available inventory for a one-night stay. Record external bookings at the reservations
              desk, then link the provider reference below. No provider is connected.
            </p>
            {stock.map((t) => (
              <div className={line} key={t.code}>
                <strong>{t.name}</strong>
                <span>{t.minimum} available</span>
              </div>
            ))}
          </SectionCard>
        </>
      )}
      <SectionCard title={channel ? 'Booking sites' : 'Agency accounts'}>
        {!support && (
          <form
            className={fields}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const percent = String(f.get('amount'));
              if (!commissionPattern.test(percent) || Number(percent) > 100) {
                setCommissionError(true);
                e.currentTarget.querySelector<HTMLInputElement>('input[name="amount"]')?.focus();
                return;
              }
              register.mutate({ branchId, name: String(f.get('name')), commissionBps: amount(f) });
            }}
          >
            <Field name="name" label="Account name" maxLength={100} />
            <div className="min-w-0">
              <Field
                name="amount"
                label="Commission (%)"
                inputMode={moneyInput.inputMode}
                placeholder={moneyInput.placeholder}
                defaultValue="0"
                aria-invalid={commissionError}
                aria-describedby={commissionError ? commissionHint : undefined}
                onChange={() => {
                  setCommissionError(false);
                  if (!register.isPending) register.reset();
                }}
              />
              {commissionError && (
                <p role="alert" id={commissionHint} className="mt-2 text-sm text-destructive">
                  Enter a commission from 0% to 100% with up to two decimal places.
                </p>
              )}
            </div>
            <Button type="submit" disabled={register.isPending} size="touch">
              Add account
            </Button>
          </form>
        )}
        <Outcome mutation={register} />
        {partners.map((p) => (
          <div key={p.id} className={line}>
            <strong className="break-all">{p.name}</strong>
            <span>{p.commissionBps / 100}%</span>
            {!p.active ? (
              <StatusPill status="Inactive" tone="neutral" />
            ) : (
              !support && (
                <div className="flex flex-wrap gap-2">
                  {confirm === p.id && (
                    <Button size="touch" variant="outline" onClick={() => setConfirm('')}>
                      Cancel
                    </Button>
                  )}
                  <Button
                    variant={confirm === p.id ? 'destructive' : 'outline'}
                    size="touch"
                    disabled={disable.isPending}
                    onClick={() =>
                      confirm === p.id ? disable.mutate({ branchId, id: p.id }) : setConfirm(p.id)
                    }
                  >
                    {confirm === p.id ? 'Confirm deactivation' : 'Deactivate'}
                  </Button>
                </div>
              )
            )}
          </div>
        ))}
        <Outcome mutation={disable} />
      </SectionCard>
      <SectionCard title="Link a reservation">
        <p className="mb-3 text-sm text-text-muted">
          One reference per stay. Commission is earned at checkout on accommodation after
          corrections, excluding tax.
        </p>
        {active.length ? (
          <form
            className={fields}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              refer.mutate({
                branchId,
                partnerId: String(f.get('account')),
                reference: String(f.get('reference')),
                confirmation: String(f.get('booking')),
              });
            }}
          >
            <Choice name="account" label="Account">
              {active.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Choice>
            <Field name="reference" label="External reference" maxLength={100} />
            <Field name="booking" label="Hotel confirmation" maxLength={100} />
            <Button type="submit" size="touch" disabled={refer.isPending}>
              Link booking
            </Button>
          </form>
        ) : (
          <p>Add an account to record its first referral.</p>
        )}
        <Outcome mutation={refer} />
      </SectionCard>
      <SectionCard title="Latest referrals" eyebrow="Up to 200 bookings">
        {!referrals.length && <p>No linked reservations yet.</p>}
        {referrals.map((r) => (
          <div className={line} key={r.id}>
            <strong className="break-all">
              {partners.find((p) => p.id === r.partnerId)?.name} · {r.reference}
            </strong>
            <span>
              {r.confirmation} · {r.status.toLowerCase().replaceAll('_', ' ')}
            </span>
            <span>{money(r.earned, r.currency)} earned</span>
          </div>
        ))}
      </SectionCard>
    </div>
  );
}

function Export({ branchId, day }: { branchId: string; day: string }) {
  const [date, setDate] = useState(day);
  const query = trpc.hotelApi.journal.useQuery(
    { branchId, day: date },
    { ...stayQuery, enabled: Boolean(date) }
  );
  function download() {
    const content = [
      'Entry,UTC,Source,Currency,Account,Side,AmountMinor',
      ...(query.data ?? []).map((row) =>
        [
          row.id,
          row.occurredAt.toISOString(),
          row.sourceKind,
          row.currency,
          row.accountCode,
          row.side,
          row.amountMinor,
        ].join(',')
      ),
    ].join('\r\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'hotel-journal-' + date + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <SectionCard title="General ledger export" eyebrow="Journal posting date · UTC">
      <div className={fields}>
        <Field label="Date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        <Button
          size="touch"
          disabled={!query.data?.length || query.isFetching || query.isError}
          onClick={download}
        >
          Download CSV
        </Button>
      </div>
      {query.error ? (
        <StayFailure error={query.error} retry={() => void query.refetch()} />
      ) : (
        <p className="mt-3 text-sm" role="status">
          {query.isFetching
            ? 'Loading postings…'
            : (query.data?.length ?? 0) + ' journal lines in minor currency units'}
        </p>
      )}
    </SectionCard>
  );
}

export function Integrations({ branchId, support, capabilities }: HotelSelection) {
  const api = trpc.hotelApi;
  const query = api.list.useQuery({ branchId }, stayQuery);
  const onSuccess = () => {
    void query.refetch();
  };
  const issue = api.issue.useMutation({ onSuccess, gcTime: 0 });
  const revoke = api.revoke.useMutation({
    onSuccess: () => {
      issue.reset();
      onSuccess();
    },
  });
  const [confirm, setConfirm] = useState('');
  if (query.error) return <StayFailure error={query.error} retry={onSuccess} />;
  if (!query.data) return <StayLoading label="Partner access" />;
  const { keys, day } = query.data;
  return (
    <div className="space-y-5">
      <SectionCard title="Availability API" eyebrow="Read only">
        <p className="text-sm">
          Send a bearer key to this property’s tenant host. Keys expire after 90 days. The response
          contains room types and availability for up to 31 nights.
        </p>
        <code className="my-4 block break-all text-sm">
          GET /api/hotel/availability?from={day}&amp;to={afterDays(day, 1)}
        </code>
        {!support && (
          <form
            className={fields}
            onSubmit={(e) => {
              e.preventDefault();
              issue.mutate({ branchId, name: String(new FormData(e.currentTarget).get('name')) });
            }}
          >
            <Field label="Key name" name="name" maxLength={100} />
            <Button size="touch" type="submit" disabled={issue.isPending || !!issue.data}>
              Issue key
            </Button>
          </form>
        )}
        <Outcome mutation={issue} message="Store this key securely. It is shown only once." />
        {issue.data && (
          <div className={line}>
            <code className="break-all">{issue.data.token}</code>
            <Button size="touch" variant="outline" onClick={() => issue.reset()}>
              Hide key
            </Button>
          </div>
        )}
        {keys.map((k) => (
          <div className={line} key={k.id}>
            <strong className="break-all">{k.name}</strong>
            <span>
              {k.active ? 'Expires ' + k.expiresAt?.toISOString().slice(0, 10) : 'Revoked'}
            </span>
            {k.active && !support && (
              <div className="flex flex-wrap gap-2">
                {confirm === k.id && (
                  <Button size="touch" variant="outline" onClick={() => setConfirm('')}>
                    Cancel
                  </Button>
                )}
                <Button
                  size="touch"
                  disabled={revoke.isPending}
                  variant={confirm === k.id ? 'destructive' : 'outline'}
                  onClick={() =>
                    confirm === k.id ? revoke.mutate({ branchId, id: k.id }) : setConfirm(k.id)
                  }
                >
                  {confirm === k.id ? 'Confirm revocation' : 'Revoke'}
                </Button>
              </div>
            )}
          </div>
        ))}
        <Outcome mutation={revoke} />
      </SectionCard>
      {capabilities.includes('hotel:reports-financial') && <Export branchId={branchId} day={day} />}
    </div>
  );
}

export function Central({ properties }: { properties: { branchId: string; name: string }[] }) {
  const [range, setRange] = useState<{ from: string; to: string; branchIds: string[] }>();
  const query = trpc.hotelCentral.search.useQuery(range ?? { branchIds: [], from: '', to: '' }, {
    ...stayQuery,
    enabled: !!range,
  });
  return (
    <div className="space-y-5">
      <SectionCard title="Search properties" eyebrow="Up to 31 nights">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            setRange({
              branchIds: f.getAll('properties').map(String),
              from: String(f.get('from')),
              to: String(f.get('to')),
            });
          }}
        >
          <fieldset className={fields}>
            <legend className="text-sm text-text-muted">Choose up to 25 properties.</legend>
            {properties.map((p, i) => (
              <label key={p.branchId} className="flex min-h-11 items-center gap-3">
                <input
                  type="checkbox"
                  className="size-5"
                  name="properties"
                  value={p.branchId}
                  defaultChecked={i < 25}
                />
                {p.name}
              </label>
            ))}
          </fieldset>
          <div className={fields}>
            <Field name="from" label="Arrival" type="date" />
            <Field name="to" label="Departure" type="date" />
            <Button size="touch" type="submit" disabled={query.isFetching || !properties.length}>
              Compare availability
            </Button>
          </div>
        </form>
      </SectionCard>
      {query.error ? (
        <StayFailure error={query.error} retry={() => void query.refetch()} />
      ) : query.isFetching ? (
        <StayLoading label="Comparing properties" />
      ) : (
        query.data?.map((p) => (
          <SectionCard
            key={p.branchId}
            title={p.name}
            eyebrow={p.pickup + ' bookings added in the last 24 hours'}
          >
            {p.stock.map((t) => (
              <div className={line} key={t.code}>
                <strong>{t.name}</strong>
                <span>{t.minimum} available on the busiest night</span>
              </div>
            ))}
            {!p.stock.length ? (
              <p>No active inventory.</p>
            ) : (
              <Link
                className={buttonVariants({ variant: 'outline', size: 'touch', className: 'mt-3' })}
                href={
                  '/hotel/reservations?new=1&branchId=' +
                  encodeURIComponent(p.branchId) +
                  '&arrival=' +
                  range?.from +
                  '&departure=' +
                  range?.to
                }
              >
                Start reservation
              </Link>
            )}
          </SectionCard>
        ))
      )}
    </div>
  );
}
