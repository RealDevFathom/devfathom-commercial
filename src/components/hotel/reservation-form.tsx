'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { StatusPill } from '@/components/ui/status-pill';
import { Textarea } from '@/components/ui/textarea';
import type { ReservationCreateRequest, ReservationQuoteRequest } from '@/lib/hotel/reservations';
import { trpc } from '@/lib/trpc';
import {
  StayFailure,
  StayLoading,
  afterDays,
  explainFailure,
  stayLink,
  stayMoney,
  stayQuery,
  type Reservations,
  type StaySelection,
} from './stay-display';

type Guest = Reservations['guests'][number];
type Options = Reservations['options'];
const cycleNames: Record<string, string> = {
  NIGHTLY: 'Nightly',
  WEEKLY: 'Weekly',
  MONTHLY: 'Monthly',
  SLOT: 'Day use',
};
const kindNames: Record<string, string> = { ROOM: 'Room', BED: 'Bed', UNIT: 'Unit' };

type Initial = { arrival: string; departure?: string; roomTypeId: string };
export function ReservationForm({
  selection,
  initial,
}: {
  selection: StaySelection;
  initial?: Initial;
}) {
  const { branchId, tasks } = selection;
  const options = trpc.hotelReservations.options.useQuery({ branchId }, stayQuery);
  if (options.error)
    return <StayFailure error={options.error} retry={() => void options.refetch()} />;
  if (!options.data) return <StayLoading label="Rooms and rates" />;
  if (!options.data.roomTypes.some((type) => type.plans.length)) {
    return (
      <SectionCard title="No published rates">
        <p className="mb-3 text-sm text-text-muted">
          A property manager must publish a rate for an active room type before you can take
          reservations.
        </p>
        {tasks.includes('/hotel/settings/rates') && (
          <Link
            className={buttonVariants({ size: 'touch' })}
            href={stayLink('/hotel/settings/rates', branchId)}
          >
            Open rates
          </Link>
        )}
      </SectionCard>
    );
  }
  return <Booking branchId={branchId} options={options.data} initial={initial} />;
}

function Booking({
  branchId,
  options,
  initial,
}: {
  branchId: string;
  options: Options;
  initial?: Initial;
}) {
  const router = useRouter();
  const firstDay =
    initial?.arrival &&
    initial.arrival >= options.businessDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(initial.arrival) &&
    afterDays(initial.arrival, 0) === initial.arrival
      ? initial.arrival
      : options.businessDate;
  const [typeId, setTypeId] = useState(
    options.roomTypes.find((t) => t.id === initial?.roomTypeId && t.plans.length)?.id ?? ''
  );
  const [quantity, setQuantity] = useState(1);
  const [planId, setPlanId] = useState('');
  const [arrival, setArrival] = useState(firstDay);
  const [departure, setDeparture] = useState(() =>
    initial?.arrival === firstDay &&
    initial.departure &&
    /^\d{4}-\d{2}-\d{2}$/.test(initial.departure) &&
    afterDays(initial.departure, 0) === initial.departure &&
    initial.departure > firstDay &&
    initial.departure <= afterDays(firstDay, 60)
      ? initial.departure
      : afterDays(firstDay, 1)
  );
  const [dateNotice, setDateNotice] = useState(
    (initial?.arrival && initial.arrival !== firstDay) ||
      (initial?.departure && initial.departure !== departure)
      ? 'The requested dates are outside the booking range. Review the suggested dates before booking.'
      : ''
  );
  const [request, setRequest] = useState<ReservationQuoteRequest>();
  const [guest, setGuest] = useState<Guest>();
  const lastAttempt = useRef<{ payload: string; key: string } | null>(null);
  const create = trpc.hotelReservations.create.useMutation({ gcTime: 0 });
  const waitlist = trpc.hotelReservations.waitlist.useMutation({ gcTime: 0 });
  const busy = create.isPending || create.isSuccess || waitlist.isPending || waitlist.isSuccess;
  const type = options.roomTypes.find((t) => t.id === typeId);
  const plan = type?.plans.find((p) => p.id === planId);
  const bed = type?.inventoryKind === 'BED';
  const slot = plan?.billingCycle === 'SLOT';
  const minimum = Math.max(plan?.minimumNights ?? 1, 1);
  const earliest = afterDays(arrival, minimum);
  const quote = trpc.hotelReservations.quote.useQuery(
    request ?? {
      branchId,
      roomTypeId: '',
      ratePlanId: '',
      arrivalDate: '',
      departureDate: '',
      adults: 1,
      children: 0,
    },
    { ...stayQuery, enabled: Boolean(request) }
  );
  const priced = request && !quote.isFetching && !quote.error ? quote.data : undefined;

  const validQuantity = Number.isInteger(quantity) && quantity >= 1 && quantity <= 10;
  const mustWait = priced && priced.available < quantity;
  function clearQuote() {
    if (busy) return;
    setRequest(undefined);
    create.reset();
    waitlist.reset();
  }
  function adjustDeparture(nextArrival: string, nights: number) {
    const earliestDate = afterDays(nextArrival, nights);
    if (departure < earliestDate) {
      setDeparture(earliestDate);
      setDateNotice(
        'Departure moved to ' +
          earliestDate +
          ' to meet the minimum stay of ' +
          nights +
          (nights === 1 ? ' night.' : ' nights.')
      );
    } else setDateNotice('');
  }
  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!type || !plan || busy) return;
    create.reset();
    waitlist.reset();
    const values = new FormData(event.currentTarget);
    const gender = values.get('gender');
    const next: ReservationQuoteRequest = {
      branchId,
      arrivalDate: arrival,
      departureDate: slot ? afterDays(arrival, 1) : departure,
      roomTypeId: type.id,
      ratePlanId: plan.id,
      adults: bed ? 1 : Number(values.get('adults')),
      children: bed ? 0 : Number(values.get('children')),
      ...(gender === 'MALE' || gender === 'FEMALE' ? { gender } : {}),
      ...(slot
        ? { slotStart: String(values.get('slotStart')), slotEnd: String(values.get('slotEnd')) }
        : {}),
    };
    if (request && JSON.stringify(next) === JSON.stringify(request)) void quote.refetch();
    else setRequest(next);
  }

  function hold(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!request || !priced || !validQuantity || busy) return;
    const fields = new FormData(event.currentTarget);
    const text = (key: string) => String(fields.get(key) ?? '').trim();
    const details: Omit<ReservationCreateRequest, 'idempotencyKey'> = {
      ...request,
      quantity,
      source: text('source') as ReservationCreateRequest['source'],
      guest: guest
        ? { id: guest.id, firstName: guest.firstName, lastName: guest.lastName }
        : {
            firstName: text('firstName'),
            lastName: text('lastName'),
            email: text('email') || undefined,
            phone: text('phone') || undefined,
          },
      specialRequests: text('specialRequests') || undefined,
    };
    // Reuse the same operation key after a lost response. A changed stay or
    // guest represents a new request. No guest data goes into web storage.
    const payload = JSON.stringify([mustWait, details]);
    if (lastAttempt.current?.payload !== payload) {
      lastAttempt.current = { payload, key: crypto.randomUUID() };
    }
    const input = { ...details, idempotencyKey: lastAttempt.current.key };
    if (mustWait)
      waitlist.mutate(input, {
        onSuccess: () => router.replace(stayLink('/hotel/reservations', branchId) + '#waitlist'),
      });
    else
      create.mutate(input, {
        onError: (error) => {
          // A rejected hold invalidates the quote. Keep the guest details for the next search.
          if (error.data?.code === 'CONFLICT') setRequest(undefined);
        },
        onSuccess: (result) => router.replace(stayLink('/hotel/reservations', branchId, result.id)),
      });
  }

  return (
    <div className="grid items-start gap-5 xl:grid-cols-2">
      <SectionCard
        eyebrow={'Business date · ' + options.businessDate}
        title="Stay and availability"
      >
        <form onSubmit={check} onChange={clearQuote}>
          <fieldset
            disabled={busy}
            className="grid min-w-0 gap-4 text-sm font-medium sm:grid-cols-2"
          >
            <div className="min-w-0">
              <label htmlFor="stay-type">Room type</label>
              <SelectField
                id="stay-type"
                name="roomTypeId"
                className="mt-2 min-h-11 w-full"
                value={typeId}
                required
                onChange={(event) => {
                  setTypeId(event.target.value);
                  clearQuote();
                  setPlanId('');
                }}
              >
                <option value="" disabled>
                  Choose type
                </option>
                {options.roomTypes.map((t) => (
                  <option key={t.id} value={t.id} disabled={!t.plans.length}>
                    {t.name} · {kindNames[t.inventoryKind]}
                    {!t.plans.length ? ' (no rate)' : ''}
                  </option>
                ))}
              </SelectField>
            </div>
            <div className="min-w-0">
              <label htmlFor="stay-rate">Rate plan</label>
              <SelectField
                id="stay-rate"
                name="ratePlanId"
                className="mt-2 min-h-11 w-full"
                value={planId}
                required
                disabled={!type || busy}
                onChange={(event) => {
                  const id = event.target.value;
                  setPlanId(id);
                  clearQuote();
                  const days = type?.plans.find((p) => p.id === id)?.minimumNights ?? 1;
                  adjustDeparture(arrival, Math.max(days, 1));
                }}
              >
                <option value="" disabled>
                  Choose rate
                </option>
                {type?.plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {cycleNames[p.billingCycle]}
                  </option>
                ))}
              </SelectField>
            </div>
            <label className="min-w-0">
              {slot ? 'Visit date' : 'Arrival'}
              <Input
                type="date"
                name="arrivalDate"
                value={arrival}
                required
                min={options.businessDate}
                className="mt-2 h-11"
                onChange={(event) => {
                  const next = event.target.value;
                  setArrival(next);
                  adjustDeparture(next, minimum);
                }}
              />
            </label>
            {!slot ? (
              <label className="min-w-0">
                Departure
                <Input
                  type="date"
                  name="departureDate"
                  className="mt-2 h-11"
                  value={departure}
                  onChange={(event) => {
                    setDeparture(event.target.value);
                    setDateNotice('');
                  }}
                  min={earliest}
                  max={afterDays(arrival, 60)}
                  required
                />
                <span className="mt-1 block text-xs font-normal text-text-muted">
                  {minimum}–60 nights
                </span>
              </label>
            ) : (
              <div className="grid min-w-0 grid-cols-2 gap-2">
                <label className="min-w-0">
                  Start time
                  <Input type="time" name="slotStart" required className="mt-2 h-11" />
                </label>
                <label className="min-w-0">
                  End time
                  <Input type="time" name="slotEnd" required className="mt-2 h-11" />
                </label>
              </div>
            )}
            {(plan?.billingCycle === 'WEEKLY' || plan?.billingCycle === 'MONTHLY') && (
              <p className="text-sm font-normal text-text-muted sm:col-span-2">
                {plan.billingCycle === 'MONTHLY'
                  ? 'Monthly prices are prorated by the days in each calendar month.'
                  : 'Weekly prices are prorated over seven nights.'}{' '}
                Use the quote for your exact dates. Extend an in-house stay at the front desk.
              </p>
            )}
            <label className="sm:col-span-2">
              {bed
                ? 'Number of beds'
                : type?.inventoryKind === 'UNIT'
                  ? 'Number of units'
                  : 'Number of rooms'}
              <Input
                type="number"
                name="quantity"
                className="mt-2 h-11"
                min={1}
                max={10}
                required
                value={quantity || ''}
                onChange={(e) => setQuantity(Number(e.target.value))}
              />
              <span className="mt-1 block text-xs font-normal text-text-muted">
                Book up to 10 together. Each reservation shares the primary guest and rate.{' '}
                {bed
                  ? 'Choose beds with the same dorm requirements.'
                  : type?.inventoryKind === 'UNIT'
                    ? 'Enter occupancy per unit.'
                    : 'Enter occupancy per room.'}
              </span>
            </label>
            {bed ? (
              <div className="min-w-0 sm:col-span-2">
                <label htmlFor="stay-gender">Guest gender for dorm assignment</label>
                <SelectField
                  id="stay-gender"
                  name="gender"
                  onChange={clearQuote}
                  defaultValue=""
                  className="mt-2 min-h-11 w-full"
                >
                  <option value="">Unrestricted dorms only</option>
                  <option value="FEMALE">Female</option>
                  <option value="MALE">Male</option>
                </SelectField>
                <p className="mt-1 text-xs font-normal text-text-muted">
                  Each bed accommodates one adult.
                </p>
              </div>
            ) : (
              <>
                <label>
                  Adults per {type?.inventoryKind === 'UNIT' ? 'unit' : 'room'}
                  <Input
                    type="number"
                    name="adults"
                    min={1}
                    max={Math.min(type?.maxAdults ?? 20, 20)}
                    required
                    defaultValue={1}
                    className="mt-2 h-11"
                  />
                </label>
                <label>
                  Children per {type?.inventoryKind === 'UNIT' ? 'unit' : 'room'}
                  <Input
                    type="number"
                    name="children"
                    min={0}
                    max={Math.min(type?.maxChildren ?? 20, 20)}
                    required
                    defaultValue={0}
                    className="mt-2 h-11"
                  />
                </label>
              </>
            )}
            {dateNotice && !slot && (
              <p role="status" className="text-sm text-text-muted sm:col-span-2">
                {dateNotice}
              </p>
            )}
            <div className="sm:col-span-2">
              <Button
                type="submit"
                variant={priced?.available ? 'outline' : 'default'}
                size="touch"
                disabled={busy || !plan || quote.isFetching}
              >
                {quote.isFetching ? 'Checking…' : 'Check availability'}
              </Button>
            </div>
          </fieldset>
        </form>
        {request && quote.error && (
          <p role="alert" className="mt-4 text-sm text-destructive">
            {explainFailure(quote.error)}
          </p>
        )}
        {priced && (
          <div role="status" className="mt-5 space-y-3 border-t border-border-subtle pt-5">
            <StatusPill
              tone={mustWait ? 'warning' : 'success'}
              status={priced.available ? String(priced.available) + ' available' : 'Sold out'}
            />
            {validQuantity && (
              <dl className="space-y-2 text-sm tabular-nums">
                <div className="flex justify-between gap-2">
                  <dt>Accommodation</dt>
                  <dd>{stayMoney(BigInt(priced.netMinor) * BigInt(quantity), priced.currency)}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt>Tax and levies</dt>
                  <dd>{stayMoney(BigInt(priced.taxMinor) * BigInt(quantity), priced.currency)}</dd>
                </div>
                <div className="flex justify-between gap-2 border-t border-border-subtle pt-2 text-base font-semibold">
                  <dt>Total{quantity > 1 ? ' for ' + quantity : ''}</dt>
                  <dd>
                    {stayMoney(BigInt(priced.totalMinor) * BigInt(quantity), priced.currency)}
                  </dd>
                </div>
              </dl>
            )}
            {mustWait && (
              <p className="text-sm text-text-muted">
                Choose another date or add the request to the waitlist. A waitlist entry does not
                reserve inventory or lock a price.
              </p>
            )}
          </div>
        )}
      </SectionCard>
      <SectionCard eyebrow="Reservation" title="Primary guest">
        <GuestLookup branchId={branchId} guest={guest} onSelect={setGuest} disabled={busy} />
        <form onSubmit={hold} className="mt-4 space-y-4">
          <fieldset className="grid gap-4 text-sm font-medium sm:grid-cols-2" disabled={busy}>
            {!guest && (
              <>
                <label>
                  First name
                  <Input
                    name="firstName"
                    className="mt-2 h-11"
                    required
                    maxLength={120}
                    autoComplete="off"
                  />
                </label>
                <label>
                  Last name
                  <Input
                    name="lastName"
                    className="mt-2 h-11"
                    required
                    maxLength={120}
                    autoComplete="off"
                  />
                </label>
                <label>
                  Phone (optional)
                  <Input
                    type="tel"
                    name="phone"
                    className="mt-2 h-11"
                    minLength={3}
                    maxLength={40}
                    autoComplete="off"
                  />
                </label>
                <label>
                  Email (optional)
                  <Input
                    type="email"
                    name="email"
                    className="mt-2 h-11"
                    maxLength={254}
                    autoComplete="off"
                  />
                </label>
              </>
            )}
            <div>
              <label htmlFor="stay-source">Booking source</label>
              <SelectField
                id="stay-source"
                name="source"
                defaultValue="WALK_IN"
                required
                disabled={busy}
                className="mt-2 min-h-11 w-full"
              >
                <option value="WALK_IN">Walk-in</option>
                <option value="PHONE">Phone</option>
                <option value="EMAIL">Email</option>
                <option value="DIRECT">Direct</option>
              </SelectField>
            </div>
            <label className="sm:col-span-2">
              Special requests (optional)
              <Textarea name="specialRequests" maxLength={2000} className="mt-2" />
            </label>
          </fieldset>
          <p className="text-sm text-text-muted">
            {mustWait
              ? 'This stay is unavailable. You can retry the waitlist entry later.'
              : priced
                ? 'A hold reserves inventory for 15 minutes. Confirm it on the next screen.'
                : 'Check availability and review the price before placing a hold.'}
          </p>
          {create.error && (
            <p role="alert" className="text-sm text-destructive">
              {explainFailure(create.error)}
              {create.error.data?.code === 'CONFLICT' &&
                ' Check availability again to review current options.'}
            </p>
          )}
          {waitlist.error && (
            <p role="alert" className="text-sm text-destructive">
              {explainFailure(waitlist.error)}
            </p>
          )}
          <Button size="touch" type="submit" disabled={!priced || !validQuantity || busy}>
            {busy
              ? 'Saving…'
              : mustWait
                ? 'Add to waitlist'
                : quantity > 1
                  ? 'Hold group'
                  : 'Hold reservation'}
          </Button>
        </form>
      </SectionCard>
    </div>
  );
}

function GuestLookup({
  branchId,
  guest,
  onSelect,
  disabled,
}: {
  branchId: string;
  guest?: Guest;
  onSelect: (value?: Guest) => void;
  disabled: boolean;
}) {
  const [query, setQuery] = useState('');
  const results = trpc.hotelReservations.guests.useQuery(
    { branchId, query },
    { ...stayQuery, enabled: query.length >= 2 && !guest }
  );
  if (guest)
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <p className="break-words">
          {guest.firstName} {guest.lastName} · {guest.phone ?? guest.email}
        </p>
        <Button size="touch" variant="outline" disabled={disabled} onClick={() => onSelect()}>
          Change guest
        </Button>
      </div>
    );
  return (
    <div className="space-y-3 border-b border-border-subtle pb-4">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const term = String(new FormData(event.currentTarget).get('term')).trim();
          if (term === query) void results.refetch();
          else setQuery(term);
        }}
      >
        <label className="min-w-0 flex-1 basis-48 text-sm font-medium">
          Returning guest
          <Input
            name="term"
            type="search"
            className="mt-2 h-11"
            placeholder="Name, email or phone"
            minLength={2}
            maxLength={120}
            required
            disabled={disabled}
            autoComplete="off"
          />
        </label>
        <Button
          size="touch"
          variant="outline"
          disabled={disabled || results.isFetching}
          type="submit"
        >
          {results.isFetching ? 'Looking up…' : 'Find guest'}
        </Button>
      </form>
      {query && results.error && (
        <p role="alert" className="text-sm text-destructive">
          {explainFailure(results.error)}
        </p>
      )}
      {query &&
        !results.error &&
        results.data &&
        (results.data.length ? (
          <ul className="max-h-52 divide-y divide-border-subtle overflow-auto">
            {results.data.map((row) => (
              <li key={row.id}>
                <Button
                  variant="ghost"
                  size="touch"
                  className="h-auto min-h-11 w-full justify-start whitespace-normal break-all text-left"
                  disabled={disabled}
                  onClick={() => {
                    setQuery('');
                    onSelect(row);
                  }}
                >
                  {row.firstName} {row.lastName} {row.phone ?? row.email}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p role="status" className="text-sm text-text-muted">
            No matches. Enter the new guest’s details below.
          </p>
        ))}
    </div>
  );
}
