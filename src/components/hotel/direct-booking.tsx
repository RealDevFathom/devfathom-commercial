'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, CalendarDays, Clock3, MapPin } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { StatusPill } from '@/components/ui/status-pill';
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from '@/components/ui/dialog';
import type { BookingResponse, PublicBookingAction } from '@/server/hotel-direct-booking';
import { CopyGuestLink } from './copy-guest-link';
import { afterDays, stayMoney, StayStatus } from './stay-display';

type Property = Extract<BookingResponse, { kind: 'property' }>;
type Quote = Extract<BookingResponse, { kind: 'quote' }>;
type Stay = Extract<BookingResponse, { kind: 'stay' }>;
type Selection = Extract<PublicBookingAction, { action: 'quote' }>['selection'];

async function call(
  slug: string,
  action: PublicBookingAction,
  signal?: AbortSignal
): Promise<BookingResponse> {
  const response = await fetch('/api/book/' + encodeURIComponent(slug), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  });
  const body = await response.json();
  if (!response.ok) throw new BookingError(body.error);
  return body;
}
class BookingError extends Error {}
function explain(error: unknown) {
  return error instanceof BookingError
    ? error.message
    : 'We could not reach the property. Check your connection and try again.';
}
function localTime(date: string, zone: string) {
  return new Date(date).toLocaleString('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: zone,
  });
}

export function DirectBooking({ slug, guest = false }: { slug: string; guest?: boolean }) {
  const [page, setPage] = useState<Property | Stay>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const token = useRef('');
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      token.current = new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
      if (guest && !/^[0-9a-f]{64}$/.test(token.current)) {
        throw new BookingError('Open the full private link provided by the property.');
      }
      const result = await call(
        slug,
        guest ? { action: 'stay', token: token.current } : { action: 'property' },
        controller.signal
      );
      if (!controller.signal.aborted && result.kind !== 'quote') setPage(result);
    };
    void load().catch((reason) => {
      if (!controller.signal.aborted) setError(explain(reason));
    });
    return () => controller.abort();
  }, [guest, slug]);

  async function change(action: 'confirm' | 'cancel' | 'stay') {
    setError('');
    setPending(true);
    try {
      const update = await call(slug, { action, token: token.current });
      if (update.kind === 'stay') setPage(update);
    } catch (reason) {
      setError(explain(reason));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="min-h-dvh bg-surface-page px-4 py-8 text-text-body sm:px-8 sm:py-12">
      <div className="mx-auto max-w-5xl [overflow-wrap:anywhere]">
        <PageHeader
          eyebrow={guest ? 'Your reservation' : 'Direct booking'}
          heading={page?.name ?? (guest ? 'Your stay' : 'Book a stay')}
          description={
            page ? (
              <span className="inline-flex items-start gap-2">
                <MapPin className="mt-1 size-4 shrink-0" aria-hidden="true" />
                {page.addressLine}, {page.city}
              </span>
            ) : undefined
          }
          actions={page?.kind === 'stay' ? <StayStatus status={page.status} /> : undefined}
        />
        {!page ? (
          <SectionCard title={error ? 'Unable to open booking' : 'Checking the property'}>
            {error ? (
              <>
                <p role="alert" className="mb-4 text-sm text-destructive">
                  {error}
                </p>
                <Button size="touch" onClick={() => window.location.reload()}>
                  Try again
                </Button>
              </>
            ) : (
              <p role="status" className="text-sm text-text-muted">
                Loading stay information…
              </p>
            )}
          </SectionCard>
        ) : page.kind === 'property' ? (
          page.rates.length ? (
            <Search slug={slug} property={page} />
          ) : (
            <SectionCard title="No rates available">
              <p className="text-sm text-text-muted">
                Please contact the property for other dates or rate options.
              </p>
            </SectionCard>
          )
        ) : (
          <div className="grid items-start gap-5 md:grid-cols-2">
            <SectionCard eyebrow={page.confirmationNumber} title={page.roomTypeName}>
              <div className="space-y-4 text-sm">
                <p>{page.rateName}</p>
                <p className="flex gap-2 font-medium tabular-nums">
                  <CalendarDays className="size-5" aria-hidden="true" />
                  {page.arrivalDate}{' '}
                  {page.slotStart
                    ? '· ' + page.slotStart + ' – ' + page.slotEnd
                    : ' – ' + page.departureDate}
                </p>
                <p>
                  Adults {page.adults} · Children {page.children}
                </p>
                <Price amount={page} />
                <p className="text-text-muted">
                  Quoted accommodation only. Settle any charges with the property.
                </p>
                <Times property={page} />
              </div>
            </SectionCard>
            <SectionCard title="Manage your stay">
              <div className="space-y-4 text-sm" aria-busy={pending}>
                <p role="status">
                  {page.status === 'HOLD' && page.holdExpiresAt
                    ? 'Confirm by ' +
                      localTime(page.holdExpiresAt, page.timezone) +
                      ' (' +
                      page.timezone +
                      ') to keep your booking.'
                    : page.status === 'CONFIRMED'
                      ? 'Your reservation is confirmed. Present your confirmation number at check-in.'
                      : page.status === 'EXPIRED'
                        ? 'Your hold has expired. Search again for another stay.'
                        : page.status === 'CANCELLED'
                          ? 'Your reservation has been cancelled.'
                          : 'For changes, speak to the front desk.'}
                </p>
                <div className="flex flex-wrap gap-2">
                  {page.status === 'HOLD' && (
                    <Button size="touch" disabled={pending} onClick={() => void change('confirm')}>
                      Confirm reservation
                    </Button>
                  )}
                  {['EXPIRED', 'CANCELLED'].includes(page.status) && (
                    <a
                      className={buttonVariants({ size: 'touch' })}
                      href={'/book/' + encodeURIComponent(slug)}
                    >
                      Book another stay
                    </a>
                  )}
                  <Button
                    variant="outline"
                    size="touch"
                    disabled={pending}
                    onClick={() => void change('stay')}
                  >
                    {pending ? 'Updating…' : 'Refresh'}
                  </Button>
                </div>
                {error && (
                  <p role="alert" className="text-destructive">
                    {error}
                  </p>
                )}
                <div className="space-y-3 border-t border-border-subtle pt-4">
                  <p>
                    Save this link to return to your stay. Anyone with the link can manage the
                    booking until {localTime(page.expiresAt, page.timezone)} ({page.timezone}). Keep
                    it private.
                  </p>
                  <CopyGuestLink value={window.location.href} />
                </div>
                {['HOLD', 'CONFIRMED'].includes(page.status) && (
                  <div className="border-t border-border-subtle pt-4">
                    <Dialog>
                      <DialogTrigger
                        render={<Button size="touch" variant="destructive" disabled={pending} />}
                      >
                        Cancel reservation
                      </DialogTrigger>
                      <DialogContent>
                        <DialogTitle>Cancel this reservation?</DialogTitle>
                        <DialogDescription>
                          This releases your booking at {page.name} for {page.arrivalDate}. You
                          cannot undo the cancellation.
                        </DialogDescription>
                        <DialogFooter>
                          <DialogClose render={<Button size="touch" variant="outline" />}>
                            Keep reservation
                          </DialogClose>
                          <DialogClose
                            render={
                              <Button
                                size="touch"
                                variant="destructive"
                                onClick={() => void change('cancel')}
                              />
                            }
                          >
                            Yes, cancel
                          </DialogClose>
                        </DialogFooter>
                      </DialogContent>
                    </Dialog>
                  </div>
                )}
              </div>
            </SectionCard>
          </div>
        )}
      </div>
    </main>
  );
}

function Times({ property }: { property: Property | Stay }) {
  return (
    <div className="flex items-start gap-2 border-t border-border-subtle pt-4 text-sm text-text-muted">
      <Clock3 aria-hidden="true" className="size-4 shrink-0" />
      <p>
        Local time · {property.timezone}
        <br />
        Overnight check-in {property.checkInTime} · Check-out {property.checkOutTime}
      </p>
    </div>
  );
}
function Price({ amount }: { amount: Quote | Stay }) {
  return (
    <div className="space-y-1 border-t border-border-subtle pt-4 tabular-nums">
      <p className="flex flex-wrap items-baseline justify-between gap-2 text-text-strong">
        Stay total{' '}
        <strong className="text-2xl tracking-tight">
          {stayMoney(amount.totalMinor, amount.currency)}
        </strong>
      </p>
      <p className="text-sm text-text-muted">
        Includes {stayMoney(amount.taxMinor, amount.currency)} tax
      </p>
    </div>
  );
}

const field = 'mt-1 min-h-11 rounded-control';
const cycleNames: Record<string, string> = {
  SLOT: 'Day use',
  NIGHTLY: 'Nightly',
  WEEKLY: 'Weekly',
  MONTHLY: 'Monthly',
};
function Search({ slug, property }: { slug: string; property: Property }) {
  const router = useRouter();
  const [rateId, setRateId] = useState(property.rates[0].id);
  const [arrival, setArrival] = useState(property.earliestArrival);
  const [departure, setDeparture] = useState(afterDays(arrival, property.rates[0].minimumNights));
  const [quote, setQuote] = useState<{ details: Quote; selection: Selection }>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [contact, setContact] = useState({ firstName: '', lastName: '', email: '', phone: '' });
  const token = useRef('');
  const rate = property.rates.find((r) => r.id === rateId) ?? property.rates[0];
  const type = rate.roomType;
  const slot = rate.billingCycle === 'SLOT';
  const minimum = afterDays(arrival, rate.minimumNights);
  const resetQuote = () => {
    setQuote(undefined);
    setError('');
  };

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const selection: Selection = {
      ratePlanId: rate.id,
      arrivalDate: arrival,
      departureDate: slot ? afterDays(arrival, 1) : departure,
      adults: Number(values.get('adults')),
      children: Number(values.get('children')),
      ...(slot
        ? { slotStart: String(values.get('start')), slotEnd: String(values.get('end')) }
        : {}),
      ...(values.get('gender') ? { gender: values.get('gender') as 'MALE' | 'FEMALE' } : {}),
    };
    resetQuote();
    if (slot && selection.slotStart! >= selection.slotEnd!) {
      setError('Choose an end time after the start.');
      return;
    }
    setPending(true);
    try {
      const details = await call(slug, { action: 'quote', selection });
      if (details.kind === 'quote') {
        setQuote({ details, selection });
        token.current = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
          b.toString(16).padStart(2, '0')
        ).join('');
      }
    } catch (reason) {
      setError(explain(reason));
    } finally {
      setPending(false);
    }
  }
  async function hold(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!quote?.details.available || !token.current) return;
    setPending(true);
    setError('');
    try {
      const { phone, ...guest } = contact;
      await call(slug, {
        action: 'hold',
        guest: { ...guest, ...(phone.trim() ? { phone } : {}) },
        selection: quote.selection,
        quoteId: quote.details.quoteId,
        token: token.current,
      });
      router.replace('/book/' + encodeURIComponent(slug) + '/stay#token=' + token.current);
    } catch (reason) {
      setError(explain(reason));
      setPending(false);
    }
  }

  return (
    <div className="grid items-start gap-5 md:grid-cols-2">
      <SectionCard title="Find a stay" eyebrow="Dates and guests">
        <form onSubmit={check} onChange={resetQuote}>
          <fieldset
            disabled={pending}
            className="grid min-w-0 grid-cols-2 gap-4 text-sm font-medium"
          >
            <div className="col-span-2">
              <label htmlFor="rate">Accommodation and rate</label>
              <SelectField
                id="rate"
                value={rateId}
                className={field}
                onChange={(e) => {
                  const next = property.rates.find((r) => r.id === e.target.value);
                  if (next) {
                    setRateId(next.id);
                    setDeparture(afterDays(arrival, next.minimumNights));
                    resetQuote();
                  }
                }}
              >
                {property.rates.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.roomType.name} · {r.name}
                  </option>
                ))}
              </SelectField>
            </div>
            <label className="col-span-2 min-w-0 sm:col-span-1">
              Arrival
              <Input
                className={field}
                type="date"
                required
                min={property.earliestArrival}
                value={arrival}
                onChange={(e) => {
                  const day = e.target.value;
                  setArrival(day);
                  if (day && departure < afterDays(day, rate.minimumNights))
                    setDeparture(afterDays(day, rate.minimumNights));
                }}
              />
            </label>
            {!slot ? (
              <label className="col-span-2 min-w-0 sm:col-span-1">
                Departure
                <Input
                  type="date"
                  required
                  min={minimum}
                  max={afterDays(arrival, 60)}
                  className={field}
                  value={departure}
                  onChange={(e) => setDeparture(e.target.value)}
                />
              </label>
            ) : (
              <>
                <label>
                  Start
                  <Input type="time" name="start" defaultValue="09:00" required className={field} />
                </label>
                <label>
                  End
                  <Input type="time" name="end" defaultValue="13:00" required className={field} />
                </label>
              </>
            )}
            <label>
              Adults
              <Input
                type="number"
                key={rate.id}
                name="adults"
                className={field}
                min={1}
                max={type.inventoryKind === 'BED' ? 1 : type.maxAdults}
                defaultValue={1}
                required
              />
            </label>
            <label>
              Children
              <Input
                type="number"
                key={rate.id}
                name="children"
                className={field}
                min={0}
                max={type.maxChildren}
                defaultValue={0}
                required
                disabled={!type.maxChildren || type.inventoryKind === 'BED'}
              />
            </label>
            {type.inventoryKind === 'BED' && (
              <div className="col-span-2">
                <label htmlFor="gender">Gender for dorm allocation</label>
                <SelectField
                  name="gender"
                  id="gender"
                  className={field}
                  defaultValue=""
                  onChange={resetQuote}
                >
                  <option value="">Mixed dorm only</option>
                  <option value="FEMALE">Female</option>
                  <option value="MALE">Male</option>
                </SelectField>
              </div>
            )}
            <Button
              type="submit"
              className="col-span-2"
              size="touch"
              variant={quote?.details.available ? 'outline' : 'default'}
              disabled={pending}
            >
              {pending && !quote ? 'Checking…' : 'Check availability'}{' '}
              <ArrowRight aria-hidden="true" />
            </Button>
          </fieldset>
        </form>
        {error && !quote?.details.available && (
          <p className="mt-4 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
      </SectionCard>
      <SectionCard eyebrow={cycleNames[rate.billingCycle]} title={type.name}>
        <div className="space-y-4 text-sm">
          <p>
            {rate.name} · {slot ? 'Same day' : rate.minimumNights + ' night minimum'}
          </p>
          {type.bedConfig && <p>{type.bedConfig}</p>}
          {type.amenities.length > 0 && (
            <p className="text-text-muted">{type.amenities.slice(0, 6).join(' · ')}</p>
          )}
          <Times property={property} />
          <div role="status" className="space-y-3">
            {!quote ? (
              <p className="text-text-muted">Check availability to see the total including tax.</p>
            ) : quote.details.available ? (
              <>
                <StatusPill status="Available" tone="success" />
                <Price amount={quote.details} />
              </>
            ) : (
              <p>No availability for this stay. Try different dates or another rate.</p>
            )}
          </div>
          {quote?.details.available && (
            <form onSubmit={hold} className="space-y-4 border-t border-border-subtle pt-4">
              <h3 className="text-base font-semibold">Guest details</h3>
              <fieldset disabled={pending} className="grid min-w-0 gap-3 font-medium">
                {(
                  [
                    ['firstName', 'First name', 'text', 'given-name', 120],
                    ['lastName', 'Last name', 'text', 'family-name', 120],
                    ['email', 'Email', 'email', 'email', 254],
                    ['phone', 'Phone (optional)', 'tel', 'tel', 40],
                  ] as const
                ).map(([key, label, type, autoComplete, max]) => (
                  <label key={key}>
                    {label}
                    <Input
                      className={field}
                      type={type}
                      autoComplete={autoComplete}
                      required={key !== 'phone'}
                      minLength={key === 'phone' ? 3 : 1}
                      maxLength={max}
                      value={contact[key]}
                      onChange={(e) => setContact({ ...contact, [key]: e.target.value })}
                    />
                  </label>
                ))}
              </fieldset>
              <p className="text-text-muted">
                Hold for 15 minutes at no charge. Confirm on the next screen and save your private
                link.
              </p>
              {error && (
                <p role="alert" className="text-destructive">
                  {error}
                </p>
              )}
              <Button size="touch" type="submit" disabled={pending} className="w-full">
                {pending ? 'Holding…' : 'Hold this stay'}
              </Button>
            </form>
          )}
        </div>
      </SectionCard>
    </div>
  );
}
