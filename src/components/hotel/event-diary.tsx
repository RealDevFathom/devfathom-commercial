'use client';

import { useState, useRef, useEffect, type FormEvent } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';
import type { EventRequest } from '@/server/hotel-events';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import type { HotelSelection } from './operation-page';
import {
  fields,
  line,
  Field,
  Choice,
  Outcome,
  money,
  moneyInput,
  amount,
} from './operation-fields';
import { stayQuery, StayLoading, StayFailure, explainFailure } from './stay-display';

type Diary = inferRouterOutputs<AppRouter>['hotelEvents']['diary'];
type EventRow = Diary['events'][number];
type Notice = (message: string) => void;
const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();

export function EventDiary(selection: HotelSelection) {
  const { branchId, support } = selection;
  const [date, setDate] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState('');
  const diary = trpc.hotelEvents.diary.useQuery(
    { branchId, date: date || undefined, cursor },
    stayQuery
  );
  const reload = () => void diary.refetch();
  const newEvent = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (creating) restoreFocus.current = true;
    else if (restoreFocus.current && newEvent.current) {
      restoreFocus.current = false;
      newEvent.current.focus();
    }
  }, [creating, diary.data]);
  if (diary.error) return <StayFailure error={diary.error} retry={reload} />;
  if (!diary.data) return <StayLoading label="Event diary" />;
  const data = diary.data;
  function update(message: string) {
    setNotice(message);
    if (creating) {
      setCreating(false);
      setDate('');
      setCursor(undefined);
    }
    reload();
  }
  return (
    <div className="space-y-5">
      {notice && (
        <p role="status" className="text-sm text-success">
          {notice}
        </p>
      )}
      {creating ? (
        <EventBuilder
          diary={data}
          reload={reload}
          refreshing={diary.isFetching}
          branchId={branchId}
          onBack={() => setCreating(false)}
          onSaved={update}
        />
      ) : (
        <>
          <SectionCard
            title="Event diary"
            eyebrow={'Business date · ' + data.businessDate + ' · ' + data.timezone}
            actions={
              !support && (
                <Button
                  size="touch"
                  ref={newEvent}
                  disabled={!data.spaces.length}
                  onClick={() => {
                    setNotice('');
                    setCreating(true);
                  }}
                >
                  New event
                </Button>
              )
            }
          >
            {!data.spaces.length && (
              <p className="mb-4 text-sm text-text-muted">
                A property administrator can add a space, layout and tariff in Function spaces.
              </p>
            )}
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                const next = text(new FormData(e.currentTarget), 'date');
                if (date === next && !cursor) reload();
                setCursor(undefined);
                setDate(next);
              }}
            >
              <Field
                key={date}
                label="Event date"
                name="date"
                type="date"
                required={false}
                defaultValue={date}
              />
              <Button type="submit" size="touch" variant="outline" disabled={diary.isFetching}>
                Search
              </Button>
              <Button
                type="button"
                size="touch"
                variant="ghost"
                onClick={() => {
                  setDate('');
                  setCursor(undefined);
                  reload();
                }}
              >
                Show all
              </Button>
            </form>
            {!data.events.length && (
              <p className="mt-4 text-sm text-text-muted">
                {date ? 'No events on this date.' : 'No bookings yet.'}
              </p>
            )}
          </SectionCard>
          {data.events.map((row) => (
            <EventCard
              key={row.id + ':' + row.version}
              row={row}
              timezone={data.timezone}
              selection={selection}
              onSaved={update}
              refreshing={diary.isFetching}
            />
          ))}
          {data.next && (
            <Button size="touch" variant="outline" onClick={() => setCursor(data.next!)}>
              Older bookings
            </Button>
          )}
        </>
      )}
    </div>
  );
}

const tariffs = {
  perFunctionMinor: 'Per function',
  hourlyMinor: 'Per started hour',
  dailyMinor: 'Per day',
} as const;
type EventDetails = { title: string; organizer: string };
function EventBuilder({
  diary,
  reload,
  refreshing,
  branchId,
  onBack,
  onSaved,
}: {
  diary: Diary;
  reload: () => void;
  refreshing: boolean;
  branchId: string;
  onBack: () => void;
  onSaved: Notice;
}) {
  const [spaceId, setSpace] = useState(diary.spaces[0]?.id ?? '');
  const space = diary.spaces.find((s) => s.id === spaceId);
  const [request, setRequest] = useState<EventRequest>();
  const [details, setDetails] = useState<EventDetails>({ title: '', organizer: '' });
  const [review, setReview] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const book = trpc.hotelEvents.book.useMutation({
    gcTime: 0,
    onError: (error) => {
      if (error.data?.code !== 'CONFLICT') return;
      // Discard the stale key, never the organizer's details. The diary
      // supplies the unit prices, independently of the quote totals.
      setRequest(undefined);
      setReview(true);
      reload();
    },
  });
  const busy = book.isPending || book.isSuccess;
  const reset = () => {
    setRequest(undefined);
    book.reset();
  };
  if (!space)
    return (
      <Button size="touch" variant="outline" onClick={onBack}>
        Back to event diary
      </Button>
    );
  const rates = (Object.keys(tariffs) as EventRequest['tariff'][]).filter(
    (k) => space.pricing[k] != null
  );
  function check(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || refreshing) return;
    const form = new FormData(e.currentTarget);
    book.reset();
    // A repeated check with identical inputs must still fetch a fresh quote.
    if (request) reload();
    setAttempt((n) => n + 1);
    setRequest({
      branchId,
      spaceId,
      layout: text(form, 'layout'),
      date: text(form, 'date'),
      start: text(form, 'start'),
      end: text(form, 'end'),
      tariff: text(form, 'tariff') as EventRequest['tariff'],
      attendance: Number(form.get('attendance')),
      extras: diary.extras
        .map((extra) => ({ id: extra.id, quantity: Number(form.get('extra-' + extra.id)) }))
        .filter((r) => r.quantity > 0),
    });
  }
  return (
    <div className="space-y-4">
      <SectionCard
        title={
          <span tabIndex={-1} ref={heading} className="focus-visible:outline-ring">
            New event
          </span>
        }
        eyebrow={'Local times · ' + diary.timezone}
        actions={
          <Button size="touch" variant="outline" onClick={onBack} disabled={busy}>
            Back to diary
          </Button>
        }
      >
        <form onSubmit={check} onChange={reset} className="space-y-4">
          <fieldset disabled={busy} className={fields}>
            <Choice
              name="spaceId"
              label="Function space"
              value={spaceId}
              onChange={(e) => {
                setSpace(e.target.value);
                reset();
              }}
            >
              {diary.spaces.map((s) => (
                <option value={s.id} key={s.id}>
                  {s.name}
                </option>
              ))}
            </Choice>
            <Choice
              key={space.id}
              label="Layout and capacity"
              name="layout"
              defaultValue={space.layouts[0]?.layout}
              onChange={reset}
            >
              {space.layouts.map((l) => (
                <option key={l.layout} value={l.layout}>
                  {l.layout} · {l.capacity} guests
                </option>
              ))}
            </Choice>
            <Field name="attendance" label="Guests" type="number" min={1} max={space.maxCapacity} />
            <Field
              name="date"
              label="Event date"
              type="date"
              min={diary.businessDate}
              defaultValue={diary.businessDate}
            />
            <Field name="start" label="Start" type="time" />
            <Field name="end" label="End on the same date" type="time" />
            {rates.length ? (
              <Choice
                key={'tariff-' + space.id}
                label="Space tariff"
                name="tariff"
                defaultValue={rates[0]}
                onChange={reset}
              >
                {rates.map((rate) => (
                  <option value={rate} key={rate}>
                    {tariffs[rate]} · {money(space.pricing[rate]!, diary.currency)}
                  </option>
                ))}
              </Choice>
            ) : (
              <p role="alert" className="text-sm text-destructive">
                Publish a space tariff before booking.
              </p>
            )}
            <p className="text-sm text-text-muted">
              {space.setupMinutes} min setup · {space.teardownMinutes} min teardown. Minimum spend{' '}
              {money(space.pricing.minimumSpendMinor ?? 0, diary.currency)}.
            </p>
          </fieldset>
          {diary.extras.length > 0 && (
            <details className="border-t border-border-subtle pt-3">
              <summary className="cursor-pointer text-sm font-medium">Catering and extras</summary>
              <p className="my-3 text-sm text-text-muted">
                Enter quantities for services included in the event package. Leave the rest blank.
              </p>
              <fieldset className={fields} disabled={busy}>
                {diary.extras.map((extra) => (
                  <Field
                    key={extra.id}
                    label={extra.name + ' · ' + money(extra.priceMinor, diary.currency)}
                    type="number"
                    name={'extra-' + extra.id}
                    required={false}
                    min={0}
                    max={100000}
                  />
                ))}
              </fieldset>
            </details>
          )}
          <Button size="touch" type="submit" disabled={!rates.length || busy || refreshing}>
            Check availability and quote
          </Button>
        </form>
      </SectionCard>
      {request && (
        <EventQuote
          key={attempt}
          input={request}
          busy={busy || refreshing}
          review={review}
          details={details}
          setDetails={setDetails}
          confirm={(quoteKey, title, organizer) =>
            book.mutate(
              { request, quoteKey, title, organizer },
              { onSuccess: () => onSaved('Event booked. The space is reserved.') }
            )
          }
        />
      )}
      <Outcome mutation={book} />
    </div>
  );
}

function EventQuote({
  details,
  setDetails,
  review,
  input,
  busy,
  confirm,
}: {
  details: EventDetails;
  setDetails: (value: EventDetails) => void;
  review: boolean;
  input: EventRequest;
  busy: boolean;
  confirm: (key: string, title: string, organizer: string) => void;
}) {
  const quote = trpc.hotelEvents.quote.useQuery(input, stayQuery);
  if (quote.error) return <StayFailure error={quote.error} retry={() => void quote.refetch()} />;
  if (!quote.data || quote.isFetching) return <StayLoading label="Event quote" />;
  const { snapshot: q, quoteKey } = quote.data;
  return (
    <SectionCard
      title="Package quote"
      eyebrow={q.space + ' · ' + q.date + ' · ' + q.start + ' – ' + q.end}
    >
      <dl className="mb-5 text-sm tabular-nums">
        {(
          [
            ['Space', q.baseMinor],
            ['Catering and extras', q.extrasMinor],
            ['Minimum spend adjustment', q.minimumAdjustmentMinor],
            [
              'Event tax · ' + q.eventServicesTaxBps / 100 + '% ' + q.priceMode.toLowerCase(),
              q.taxMinor,
            ],
            ['Total', q.totalMinor],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className={line}>
            <dt>{label}</dt>
            <dd>{money(value, q.currency)}</dd>
          </div>
        ))}
      </dl>
      <form
        className={fields}
        onSubmit={(e) => {
          e.preventDefault();
          if (busy) return;
          const form = new FormData(e.currentTarget);
          if (review && form.get('reviewed') !== quoteKey) return;
          confirm(quoteKey, text(form, 'title'), text(form, 'organizer'));
        }}
      >
        <Field
          label="Event name"
          name="title"
          minLength={2}
          maxLength={160}
          value={details.title}
          onChange={(e) => setDetails({ ...details, title: e.target.value })}
          disabled={busy}
        />
        <Field
          label="Organizer"
          name="organizer"
          minLength={2}
          maxLength={120}
          value={details.organizer}
          onChange={(e) => setDetails({ ...details, organizer: e.target.value })}
          disabled={busy}
        />
        {review && (
          <label className="flex min-h-11 items-center gap-2 text-sm font-medium" key={quoteKey}>
            <input
              type="checkbox"
              required
              name="reviewed"
              value={quoteKey}
              disabled={busy}
              className="size-4 accent-primary focus-visible:outline-ring"
            />
            I reviewed the updated total of {money(q.totalMinor, q.currency)}.
          </label>
        )}
        <Button size="touch" type="submit" disabled={busy || quote.isFetching}>
          {busy ? 'Booking…' : 'Confirm booking'}
        </Button>
      </form>
    </SectionCard>
  );
}

function EventCard({
  row,
  timezone,
  selection,
  onSaved,
  refreshing,
}: {
  row: EventRow;
  timezone: string;
  selection: HotelSelection;
  onSaved: Notice;
  refreshing: boolean;
}) {
  const { branchId, capabilities, support } = selection;
  const [action, setAction] = useState<'collect' | 'refund' | 'cancel' | 'complete'>();
  const attempt = useRef<{ value: string; key: string } | null>(null);
  const collect = trpc.hotelEvents.collect.useMutation();
  const refund = trpc.hotelEvents.refund.useMutation();
  const cancel = trpc.hotelEvents.cancel.useMutation();
  const complete = trpc.hotelEvents.complete.useMutation();
  const actions = { collect, refund, cancel, complete };
  const busy = refreshing || Object.values(actions).some((r) => r.isPending);
  const id = { branchId, id: row.id, version: row.version };
  const error = action && actions[action].error;
  const due = row.totalMinor - row.paidMinor;
  const active = row.status === 'CONFIRMED';
  const labels = {
    collect: 'Record payment',
    refund: 'Record refund',
    cancel: 'Cancel event',
    complete: 'Complete event',
  };
  const time = (at: Date) =>
    new Date(at).toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: timezone,
    });
  const open = (kind: keyof typeof actions) => {
    actions[kind].reset();
    setAction(kind);
  };
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!action || busy || support) return;
    const form = new FormData(e.currentTarget);
    const done = (message: string) => () => {
      setAction(undefined);
      onSaved(message);
    };
    const reason = text(form, 'reason');
    if (action === 'cancel')
      return cancel.mutate(
        { ...id, reason },
        { onSuccess: done('Event cancelled. The space is available again.') }
      );
    if (action === 'complete')
      return complete.mutate(id, { onSuccess: done('Event completed and revenue posted.') });
    const value = JSON.stringify([action, ...form]);
    if (attempt.current?.value !== value) attempt.current = { value, key: crypto.randomUUID() };
    const input = { ...id, amountMinor: amount(form), idempotencyKey: attempt.current.key };
    if (action === 'refund')
      refund.mutate(
        { ...input, reason, refundsPaymentId: text(form, 'receipt') },
        { onSuccess: done('Refund recorded.') }
      );
    else
      collect.mutate(
        {
          ...input,
          tender: text(form, 'tender') as 'CASH' | 'BANK' | 'EXTERNAL_CARD',
          reference: text(form, 'reference') || undefined,
        },
        { onSuccess: done('Payment recorded.') }
      );
  }
  return (
    <SectionCard
      title={<span className="break-words">{row.title}</span>}
      eyebrow={
        new Date(row.startsAt).toLocaleDateString('en-GB', {
          dateStyle: 'medium',
          timeZone: timezone,
        }) +
        ' · ' +
        time(row.startsAt) +
        ' – ' +
        time(row.endsAt)
      }
      actions={
        <StatusPill
          tone={active ? 'info' : row.status === 'COMPLETED' ? 'success' : 'neutral'}
          status={active ? 'Confirmed' : row.status === 'COMPLETED' ? 'Completed' : 'Cancelled'}
        />
      }
    >
      <p className="break-words text-sm">
        {row.organizer} · {row.space} · {row.layout} · {row.attendance} guests
      </p>
      {row.services.length > 0 && (
        <p className="mt-1 break-words text-sm text-text-muted">
          {row.services.map((s) => s.quantity + ' × ' + s.name).join(' · ')}
        </p>
      )}
      <div className={line}>
        <span>
          Total {money(row.totalMinor, row.currency)} including {money(row.taxMinor, row.currency)}{' '}
          tax
        </span>
        {active && (
          <span className="font-semibold tabular-nums">Due {money(due, row.currency)}</span>
        )}
      </div>
      {row.payments.map((p) => (
        <p key={p.id} className="my-2 text-sm tabular-nums text-text-muted">
          {p.date} · {p.refund ? 'Refund' : 'Payment'} · {p.tender.replace('_', ' ')} ·{' '}
          {money(p.amountMinor, row.currency)}
        </p>
      ))}
      {row.cancellationReason && (
        <p className="mt-2 break-words text-sm text-text-muted">{row.cancellationReason}</p>
      )}
      {!support &&
        active &&
        (!action ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {capabilities.includes('hotel:payments') && due > 0 && (
              <Button size="touch" disabled={busy} onClick={() => open('collect')}>
                Take deposit or payment
              </Button>
            )}
            {capabilities.includes('hotel:refunds') && row.paidMinor > 0 && (
              <Button size="touch" variant="outline" disabled={busy} onClick={() => open('refund')}>
                Refund payment
              </Button>
            )}
            {!due && (
              <Button size="touch" disabled={busy} onClick={() => open('complete')}>
                Complete event
              </Button>
            )}
            {!row.paidMinor && (
              <Button size="touch" variant="outline" disabled={busy} onClick={() => open('cancel')}>
                Cancel event
              </Button>
            )}
          </div>
        ) : (
          <form onSubmit={submit} className="mt-4 space-y-3">
            <fieldset disabled={busy} className={fields}>
              {action === 'refund' && (
                <Choice
                  name="receipt"
                  label="Original payment"
                  defaultValue={row.payments.find((p) => p.refundableMinor)?.id}
                >
                  {row.payments
                    .filter((p) => p.refundableMinor > 0)
                    .map((p) => (
                      <option value={p.id} key={p.id}>
                        {p.date} · {p.tender} · {money(p.refundableMinor, row.currency)} ·{' '}
                        {p.id.slice(-6)}
                      </option>
                    ))}
                </Choice>
              )}
              {action === 'collect' && (
                <>
                  <Choice label="Tender" name="tender" defaultValue="CASH">
                    <option value="CASH">Cash</option>
                    <option value="BANK">Bank</option>
                    <option value="EXTERNAL_CARD">External card</option>
                  </Choice>
                  <Field
                    name="reference"
                    label="Receipt reference (required for non-cash)"
                    required={false}
                    maxLength={80}
                    autoComplete="off"
                  />
                </>
              )}
              {(action === 'collect' || action === 'refund') && (
                <Field label={'Amount in ' + row.currency} name="amount" {...moneyInput} />
              )}
              {(action === 'cancel' || action === 'refund') && (
                <Field name="reason" label="Reason" minLength={3} maxLength={300} />
              )}
            </fieldset>
            <p className="text-sm text-text-muted">
              {action === 'cancel'
                ? 'Cancelling releases the space.'
                : action === 'complete'
                  ? 'Confirm service has ended to recognize revenue and close the contract.'
                  : 'Record only settled funds. Never enter a card number.'}
            </p>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {explainFailure(error)}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                size="touch"
                variant={action === 'cancel' || action === 'refund' ? 'destructive' : 'default'}
                type="submit"
                disabled={busy}
              >
                {labels[action]}
              </Button>
              <Button
                size="touch"
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => setAction(undefined)}
              >
                Go back
              </Button>
            </div>
          </form>
        ))}
    </SectionCard>
  );
}
