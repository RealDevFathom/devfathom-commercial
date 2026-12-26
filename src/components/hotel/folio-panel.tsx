'use client';
import { useState } from 'react';
import Link from 'next/link';
import { HOTEL_EXTRA_RECURRENCE_LABELS } from '@/lib/hotel/extras';
import { trpc } from '@/lib/trpc';
import { Button, buttonVariants } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import {
  amount,
  Choice,
  Field,
  fields,
  line,
  money,
  moneyInput,
  Outcome,
} from './operation-fields';
import type { HotelSelection } from './operation-page';
import { stayLink, stayQuery, StayFailure, StayLoading } from './stay-display';

const receiptTender = (t: string) =>
  t === 'EXTERNAL_CARD' ? 'External card' : t === 'BANK' ? 'Bank' : 'Cash';
const receiptLabel = (d: string) => (d === 'REFUND' ? 'Refund' : 'Collection');
export function Folios(props: HotelSelection) {
  if (props.reservationId) return <Statement {...props} reservationId={props.reservationId} />;
  return <Register {...props} />;
}
function Register({ branchId }: HotelSelection) {
  const [query, setQuery] = useState('');
  const list = trpc.hotelFolios.register.useQuery({ branchId, query }, stayQuery);
  return (
    <SectionCard title={query ? 'Search results' : 'Open folios'}>
      <form
        className="mb-4 flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(String(new FormData(e.currentTarget).get('query')).trim());
        }}
      >
        <Field label="Folio number" name="query" maxLength={100} required={false} />
        <Button type="submit" size="touch">
          Find folio
        </Button>
        {query && (
          <Button type="reset" size="touch" variant="outline" onClick={() => setQuery('')}>
            Show open
          </Button>
        )}
      </form>
      {list.error ? (
        <StayFailure error={list.error} retry={() => void list.refetch()} />
      ) : !list.data ? (
        <StayLoading label="Folios" />
      ) : list.data.length ? (
        list.data.map((f) => (
          <div className={line} key={f.reservationId}>
            <Link
              className="font-semibold underline"
              href={stayLink('/hotel/folio', branchId, f.reservationId)}
            >
              {f.folioNumber}
            </Link>
            <StatusPill status={f.status === 'CLOSED' ? 'Closed' : 'Open'} />
            <strong className="tabular-nums">{money(f.balanceMinor, f.currency)}</strong>
          </div>
        ))
      ) : (
        <p>No matching bills. A new reservation opens a folio.</p>
      )}
    </SectionCard>
  );
}

// Keep the same key after a transport error. A changed form represents a
// separate command and receives a new key, even on the same folio.
function useCommandKey() {
  const [last, setLast] = useState<{ body: string; key: string }>();
  return {
    forInput: (values: unknown) => {
      const body = JSON.stringify(values);
      if (last?.body === body) return last.key;
      const key = crypto.randomUUID();
      setLast({ body, key });
      return key;
    },
    clear: () => setLast(undefined),
  };
}
function Statement({
  branchId,
  reservationId,
  capabilities,
  support,
}: HotelSelection & { reservationId: string }) {
  const input = { branchId, reservationId };
  const query = trpc.hotelFolios.statement.useQuery(input, stayQuery);
  const [tender, setTender] = useState<'CASH' | 'BANK' | 'EXTERNAL_CARD'>('CASH');
  const command = useCommandKey();
  const refresh = () => {
    command.clear();
    void query.refetch();
  };
  const attach = trpc.hotelFolios.attachExtra.useMutation({ onSuccess: refresh });
  const stop = trpc.hotelFolios.stopExtra.useMutation({ onSuccess: refresh });
  const extra = trpc.hotelFolios.postExtra.useMutation({ onSuccess: refresh });
  const reverse = trpc.hotelFolios.reverse.useMutation({ onSuccess: refresh });
  const post = trpc.hotelFolios.postNights.useMutation({ onSuccess: refresh });
  const payment = trpc.hotelPayments.collect.useMutation({ onSuccess: refresh });
  const refund = trpc.hotelPayments.refund.useMutation({ onSuccess: refresh });
  if (query.error) return <StayFailure error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <StayLoading label="Guest bill" />;
  const { folio: f, balanceMinor, day, dates, extras, pending } = query.data;
  const once = extras.filter((t) => t.recurring === 'NONE');
  const services = extras.filter(
    (t) => t.recurring !== 'NONE' && !f.stayExtras.some((x) => x.catalogItemId === t.id)
  );
  const open = f.status === 'OPEN';
  const busy =
    attach.isPending ||
    stop.isPending ||
    query.isFetching ||
    extra.isPending ||
    reverse.isPending ||
    payment.isPending ||
    refund.isPending ||
    post.isPending;
  const price = (n: number | bigint) => money(n, f.currency);
  const reference = { branchId, folioId: f.id };
  const charges = f.entries.reduce(
    (s, r) => s + (r.reversesEntryId ? -r.grossMinor : r.grossMinor),
    BigInt(0)
  );
  const printable = f.status === 'CLOSED' ? 'Final invoice' : 'Interim statement';
  const pendingTotal = pending.reduce((s, n) => s + n.totalMinor, BigInt(0));
  return (
    <div data-report-print="" className="space-y-5">
      <SectionCard
        eyebrow={printable + ' · ' + (dates.invoiceDate ?? day)}
        title={f.folioNumber}
        actions={
          <div className="flex flex-wrap gap-2 print:hidden">
            <Link
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
              href={stayLink('/hotel/folio', branchId)}
            >
              All folios
            </Link>
            <Button size="touch" variant="outline" onClick={() => window.print()}>
              Print {open ? 'statement' : 'invoice'}
            </Button>
          </div>
        }
      >
        <p className="mb-4 text-sm text-text-muted">
          {query.data.property} · Booking {f.reservation.confirmationNumber}
          <span className="block">
            Booked for {f.reservation.arrivalDate.toISOString().slice(0, 10)} –{' '}
            {f.reservation.departureDate.toISOString().slice(0, 10)}
          </span>
          {(dates.checkInDate || dates.checkOutDate) && (
            <span className="block">
              {dates.checkInDate && <>Checked in {dates.checkInDate} · </>}
              {dates.checkOutDate && <>Checked out {dates.checkOutDate} · </>}
              {dates.timezone}
            </span>
          )}
        </p>
        <div className="grid gap-4 sm:grid-cols-3">
          <Stat label="Posted charges" valueClassName="text-xl" value={price(charges)} />
          <Stat label="Net paid" valueClassName="text-xl" value={price(charges - balanceMinor)} />
          <Stat
            label={balanceMinor < BigInt(0) ? 'Guest credit' : 'Balance due'}
            valueClassName="text-xl"
            value={price(balanceMinor < BigInt(0) ? -balanceMinor : balanceMinor)}
          />
        </div>
        {!!pending.length && (
          <div className={line}>
            <span>
              {pending.length} pending {pending.length === 1 ? 'charge' : 'charges'} ·{' '}
              {price(pendingTotal)}
            </span>
            {capabilities.includes('hotel:front-desk') && (
              <Button
                className="print:hidden"
                size="touch"
                disabled={busy}
                onClick={() => post.mutate(input)}
              >
                Post charges
              </Button>
            )}
          </div>
        )}
        <Outcome mutation={post} />
      </SectionCard>
      <SectionCard title="Charges and reversals">
        {!f.entries.length && <p>No charges have been posted yet.</p>}
        {f.entries.map((r) => (
          <div key={r.id} className={line}>
            <div>
              <strong>
                {r.reversesEntryId ? 'Reversal · ' : ''}
                {r.description}
              </strong>
              <p className="text-text-muted">
                {r.quantity} × {price(r.unitMinor)} · Tax {price(r.taxMinor)}
              </p>
            </div>
            <strong className="tabular-nums">
              {price(r.reversesEntryId ? -r.grossMinor : r.grossMinor)}
            </strong>
            {open &&
              capabilities.includes('hotel:folio-adjust') &&
              !r.reversesEntryId &&
              !f.entries.some((e) => e.reversesEntryId === r.id) && (
                <details className="w-full print:hidden">
                  <summary className="cursor-pointer py-3 font-medium">Reverse this charge</summary>
                  <form
                    className={fields}
                    onSubmit={(e) => {
                      e.preventDefault();
                      reverse.mutate({
                        branchId,
                        entryId: r.id,
                        reason: String(new FormData(e.currentTarget).get('reason')),
                      });
                    }}
                  >
                    <Field
                      label="Reason for reversal"
                      name="reason"
                      minLength={3}
                      maxLength={500}
                    />
                    <Button variant="destructive" type="submit" size="touch" disabled={busy}>
                      Reverse {price(r.grossMinor)}
                    </Button>
                  </form>
                </details>
              )}
          </div>
        ))}
        <Outcome mutation={reverse} />
      </SectionCard>
      <SectionCard title="Receipts and refunds">
        {!f.payments.length && <p>No payments received yet.</p>}
        {f.payments.map((r) => {
          const refundable =
            r.amountMinor -
            f.payments
              .filter((p) => p.refundsPaymentId === r.id)
              .reduce((s, p) => s + p.amountMinor, BigInt(0));
          return (
            <div key={r.id} className={line}>
              <div className="min-w-0 break-words">
                <strong>
                  {receiptLabel(r.direction)} · {receiptTender(r.tender)}
                </strong>
                <p className="font-mono text-xs">{r.id}</p>
              </div>
              <strong>{price(r.amountMinor)}</strong>
              {open &&
                !support &&
                r.direction === 'COLLECTION' &&
                refundable > BigInt(0) &&
                capabilities.includes('hotel:refunds') && (
                  <details className="w-full print:hidden">
                    <summary className="cursor-pointer py-3">
                      Record refund · {price(refundable)} available
                    </summary>
                    <form
                      className={fields}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const form = new FormData(e.currentTarget);
                        const data = {
                          ...reference,
                          refundsPaymentId: r.id,
                          amountMinor: amount(form),
                          reason: String(form.get('reason')),
                        };
                        refund.mutate({ ...data, idempotencyKey: command.forInput(data) });
                      }}
                    >
                      <Field label={'Refund (' + f.currency + ')'} name="amount" {...moneyInput} />
                      <Field label="Reason" name="reason" minLength={3} maxLength={300} />
                      <Button size="touch" variant="destructive" disabled={busy} type="submit">
                        Confirm refund record
                      </Button>
                    </form>
                  </details>
                )}
            </div>
          );
        })}
        <Outcome mutation={refund} />
      </SectionCard>
      {open && ['CONFIRMED', 'CHECKED_IN'].includes(f.reservation.status) && (
        <div className="grid gap-5 print:hidden lg:grid-cols-2">
          <SectionCard title="Add a charge">
            {once.length ? (
              <form
                className="grid gap-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  const data = {
                    ...reference,
                    catalogItemId: String(form.get('extra')),
                    quantity: Number(form.get('quantity')),
                  };
                  extra.mutate({ ...data, idempotencyKey: command.forInput(data) });
                }}
              >
                <Choice label="Catalog item" name="extra">
                  {once.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name} · {price(e.priceMinor)}
                    </option>
                  ))}
                </Choice>
                <Field
                  label="Quantity"
                  type="number"
                  min={1}
                  max={10000}
                  defaultValue="1"
                  name="quantity"
                />
                <Button size="touch" type="submit" variant="outline" disabled={busy}>
                  Post extra
                </Button>
              </form>
            ) : (
              <p>Set up active extras in the property catalog to post charges.</p>
            )}
            <Outcome mutation={extra} />
            {f.reservation.status === 'CHECKED_IN' && !!services.length && (
              <form
                className="mt-4 grid gap-3 border-t border-border-subtle pt-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  attach.mutate({
                    ...reference,
                    catalogItemId: String(new FormData(e.currentTarget).get('item')),
                  });
                }}
              >
                <Choice label="Scheduled service" name="item">
                  {services.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} · {price(t.priceMinor)} ·{' '}
                      {HOTEL_EXTRA_RECURRENCE_LABELS[t.recurring]}
                    </option>
                  ))}
                </Choice>
                <p className="text-sm text-text-muted">
                  Starts on {day}. Charges post with accommodation. Period charges repeat each
                  Monday or on the first of the month.
                </p>
                <Button size="touch" variant="outline" disabled={busy} type="submit">
                  Schedule service
                </Button>
              </form>
            )}
            {f.stayExtras.map((t) => (
              <div className={line} key={t.id}>
                {t.description} · {HOTEL_EXTRA_RECURRENCE_LABELS[t.recurrence]}{' '}
                {t.stopDate ? (
                  'Stopped'
                ) : (
                  <Button
                    variant="outline"
                    size="touch"
                    disabled={busy}
                    onClick={() => stop.mutate({ ...reference, id: t.id })}
                  >
                    Stop today
                  </Button>
                )}
              </div>
            ))}
            <Outcome mutation={attach} />
            <Outcome mutation={stop} />
          </SectionCard>
          {!support && capabilities.includes('hotel:payments') && (
            <SectionCard title="Record a payment">
              <p className="mb-3 text-sm text-text-muted">
                Record funds already received. Use a separate receipt for each part of a split
                payment.
              </p>
              <form
                className="grid gap-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  const data = {
                    ...reference,
                    amountMinor: amount(form),
                    deposit: form.has('deposit'),
                    tender,
                    reference: tender === 'CASH' ? undefined : String(form.get('reference')),
                  };
                  payment.mutate({ ...data, idempotencyKey: command.forInput(data) });
                }}
              >
                <Choice
                  label="Received by"
                  value={tender}
                  onChange={(e) => setTender(e.target.value as typeof tender)}
                >
                  <option value="CASH">Cash</option>
                  <option value="EXTERNAL_CARD">External card terminal</option>
                  <option value="BANK">Bank transfer</option>
                </Choice>
                {tender !== 'CASH' && (
                  <Field label="Settlement reference only" name="reference" maxLength={80} />
                )}
                <Field
                  key={balanceMinor.toString()}
                  label={'Amount (' + f.currency + ')'}
                  name="amount"
                  {...moneyInput}
                  defaultValue={
                    balanceMinor > BigInt(0) ? (Number(balanceMinor) / 100).toFixed(2) : ''
                  }
                />
                {f.reservation.status === 'CONFIRMED' && (
                  <label>
                    <input type="checkbox" name="deposit" /> Advance deposit
                  </label>
                )}
                <Button size="touch" type="submit" disabled={busy}>
                  Record payment
                </Button>
              </form>
              <Outcome mutation={payment} message="Payment recorded. The receipt appears above." />
            </SectionCard>
          )}
        </div>
      )}
      {capabilities.includes('hotel:front-desk') && (
        <Link
          className={buttonVariants({
            size: 'touch',
            variant: 'outline',
            className: 'print:hidden',
          })}
          href={stayLink('/hotel/front-desk', branchId, reservationId)}
        >
          Return to front desk
        </Link>
      )}
    </div>
  );
}

export function Payments({ branchId }: HotelSelection) {
  const [date, setDate] = useState<string>();
  const [cursor, setCursor] = useState<string>();
  const data = trpc.hotelPayments.register.useQuery({ branchId, date, cursor }, stayQuery);
  return (
    <div className="space-y-5">
      <SectionCard
        title="Settlement register"
        actions={
          <Button
            className="print:hidden"
            size="touch"
            variant="outline"
            onClick={() => window.print()}
          >
            Print register
          </Button>
        }
      >
        <div className="mb-4 max-w-xs">
          <Field
            type="date"
            label="Business date"
            value={date ?? data.data?.date ?? ''}
            onChange={(e) => {
              setDate(e.target.value || undefined);
              setCursor(undefined);
            }}
          />
        </div>
        {data.error ? (
          <StayFailure error={data.error} retry={() => void data.refetch()} />
        ) : !data.data ? (
          <StayLoading label="Receipts" />
        ) : (
          <>
            <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {data.data.totals.map((t) => (
                <Stat
                  key={t.tender + t.direction + t.currency}
                  label={receiptTender(t.tender) + ' · ' + receiptLabel(t.direction)}
                  valueClassName="text-xl"
                  value={money(t._sum.amountMinor ?? 0, t.currency)}
                />
              ))}
            </div>
            {!data.data.rows.length && <p>No payments on this business date.</p>}
            {data.data.rows.map((r) => (
              <div className={line} key={r.id}>
                <div className="min-w-0 break-words">
                  <Link
                    className="font-semibold underline"
                    href={stayLink('/hotel/folio', branchId, r.folio.reservationId)}
                  >
                    {r.folio.folioNumber}
                  </Link>
                  <p className="font-mono text-xs">{r.reference ?? r.id}</p>
                </div>
                <span>
                  {receiptTender(r.tender)} · {receiptLabel(r.direction)}
                </span>
                <strong className="tabular-nums">{money(r.amountMinor, r.currency)}</strong>
              </div>
            ))}
            {cursor && (
              <Button size="touch" variant="outline" onClick={() => setCursor(undefined)}>
                Latest
              </Button>
            )}
            {data.data.next && (
              <Button size="touch" onClick={() => setCursor(data.data?.next ?? undefined)}>
                Older receipts
              </Button>
            )}
          </>
        )}
      </SectionCard>
    </div>
  );
}
