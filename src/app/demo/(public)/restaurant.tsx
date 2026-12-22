'use client';

import { useState } from 'react';
import { CookingPot, Milk, Minus, Plus, Wheat } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import { amountInputError, amountInputToMinor } from '@/lib/money-input';
import { formatMoney, money, sum, type MoneyInput } from '@/lib/restaurant/money-arithmetic';
import { toKdsDisplayStatus } from '@/lib/restaurant/order-state-machine';
import { SummaryRows, Walkthrough, type DemoStep } from './walkthrough';

const steps: readonly DemoStep[] = [
  {
    label: 'Order',
    title: 'Take an order for table 4',
    description: 'Choose the dishes and portions for two guests at Karahi Khaas.',
    tip: 'Add a naan and change the spice level. The kitchen gets the details on the same ticket.',
    action: 'Send to kitchen',
  },
  {
    label: 'Kitchen',
    title: 'Prepare the order',
    description: 'Start each item on the kitchen display and mark it ready for the server.',
    tip: 'Each line moves independently. Recall a ready item if it needs more time.',
    action: 'Serve and bill',
  },
  {
    label: 'Bill',
    title: 'Settle the bill',
    description: 'The guests at table 4 are paying in cash.',
    tip: 'Enter more than the total to see how much change to give back, or choose exact cash.',
    action: 'Record cash payment',
  },
  {
    label: 'Receipt',
    title: 'Receipt 0412',
    description: 'The bill is paid and table 4 is available again.',
    tip: 'Compare the cash received with the amount added to the drawer after change.',
  },
];

const menu = [
  { name: 'Chicken Karahi', unit: 'Half', price: 1850, icon: CookingPot },
  { name: 'Plain Naan', unit: 'Piece', price: 90, icon: Wheat },
  { name: 'Sweet Lassi', unit: 'Glass', price: 320, icon: Milk },
];
const earlierCashSales = 24600;

const kitchenActions = {
  QUEUED: { label: 'Start', next: 'FIRING', tone: 'info' },
  FIRING: { label: 'Mark ready', next: 'PREPARED', tone: 'warning' },
  PREPARED: { label: 'Recall', next: 'FIRING', tone: 'success' },
} as const;

const rupees = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function rs(value: MoneyInput) {
  return `Rs ${rupees.format(money(value).toNumber())}`;
}

export function RestaurantDemo() {
  const [step, setStep] = useState(0);
  const [quantities, setQuantities] = useState<Record<string, number>>({ 'Chicken Karahi': 1 });
  const [spice, setSpice] = useState('Medium');
  const [kitchen, setKitchen] = useState<Record<string, keyof typeof kitchenActions>>({});
  const [cash, setCash] = useState('');

  const order = menu.filter(({ name }) => quantities[name] > 0);
  const subtotal = sum(order.map(({ name, price }) => money(price).times(quantities[name])));
  const tax = subtotal.times('0.16');
  const total = subtotal.plus(tax);
  const ready = order.filter(({ name }) => kitchen[name] === 'PREPARED').length;
  const tender = amountInputToMinor(cash);
  const received = tender.status === 'OK' ? money(tender.minor).div(100) : null;
  const change = received?.minus(total);
  const error =
    tender.status === 'INVALID'
      ? amountInputError(tender.reason)
      : change?.isNegative()
        ? `The payment is short by ${rs(change.abs())}.`
        : undefined;

  function adjust(name: string, delta: number) {
    setQuantities({ ...quantities, [name]: (quantities[name] ?? 0) + delta });
    setKitchen({ ...kitchen, [name]: 'QUEUED' });
    setCash('');
  }

  const blocked = [
    order.length === 0 ? 'Add at least one item to send the ticket.' : undefined,
    ready < order.length ? 'Mark every item ready before serving.' : undefined,
    error || !change ? 'Enter enough cash to cover the bill or choose exact cash.' : undefined,
  ][step];

  return (
    <Walkthrough
      vertical="restaurant"
      steps={steps}
      step={step}
      onStep={setStep}
      summaryTitle="Ticket 0412"
      blocked={blocked}
      summary={
        step === 3 ? (
          <>
            <StatusPill status="Paid" />
            <SummaryRows
              rows={[
                ['Cash received', rs(received ?? 0)],
                ['Change returned', rs(change ?? 0)],
                ['Earlier cash sales', rs(earlierCashSales)],
                ['Added to drawer', rs(total)],
                ['Shift cash sales', rs(total.plus(earlierCashSales))],
              ]}
            />
          </>
        ) : (
          <SummaryRows
            rows={[
              [
                'Table 4',
                step === 1
                  ? `${ready} of ${order.length} lines ready`
                  : step === 2
                    ? 'Served'
                    : 'Dine-in',
              ],
              ['Subtotal', rs(subtotal)],
              ['Sample tax (16%)', rs(tax)],
              ['Total', rs(total)],
            ]}
          />
        )
      }
    >
      {step === 0 && (
        <>
          <ul className="divide-y divide-border-subtle">
            {menu.map(({ name, price, unit, icon: Icon }) => {
              const quantity = quantities[name] ?? 0;
              return (
                <li key={name} className="flex flex-wrap items-center gap-2 py-3">
                  <Icon aria-hidden className="mr-2 hidden size-5 text-text-muted sm:block" />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">{name}</p>
                    <p className="text-sm text-text-muted tabular-nums">
                      {unit} · {rs(price)}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="touch"
                    className="w-11 border-input"
                    aria-label={`Remove ${name}`}
                    disabled={!quantity}
                    onClick={() => adjust(name, -1)}
                  >
                    <Minus aria-hidden />
                  </Button>
                  <output
                    className="w-6 text-center font-mono tabular-nums"
                    aria-label={`${name} quantity`}
                  >
                    {quantity}
                  </output>
                  <Button
                    variant="outline"
                    size="touch"
                    className="w-11 border-input"
                    aria-label={`Add ${name}`}
                    disabled={quantity >= 9}
                    onClick={() => adjust(name, 1)}
                  >
                    <Plus aria-hidden />
                  </Button>
                </li>
              );
            })}
          </ul>
          {quantities['Chicken Karahi'] > 0 && (
            <div
              role="group"
              aria-label="Karahi spice level"
              className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-4"
            >
              <span className="mr-auto text-sm font-medium max-sm:basis-full">
                Karahi spice level
              </span>
              {['Mild', 'Medium', 'Desi hot'].map((level) => (
                <Button
                  key={level}
                  variant="outline"
                  className="border-input aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken"
                  size="touch"
                  aria-pressed={spice === level}
                  onClick={() => {
                    if (spice === level) return;
                    setSpice(level);
                    setKitchen({ ...kitchen, 'Chicken Karahi': 'QUEUED' });
                  }}
                >
                  {level}
                </Button>
              ))}
            </div>
          )}
        </>
      )}
      {step === 1 && (
        <ul className="divide-y divide-border-subtle">
          {order.map(({ name, unit }) => {
            const status = kitchen[name] ?? 'QUEUED';
            const action = kitchenActions[status];
            return (
              <li key={name} className="flex flex-wrap items-center gap-3 py-4">
                <div className="mr-auto">
                  <p className="font-semibold">
                    {quantities[name]} × {name}
                  </p>
                  <p className="text-sm text-text-muted">
                    {unit}
                    {name === 'Chicken Karahi' && ` · ${spice}`}
                  </p>
                </div>
                <StatusPill status={toKdsDisplayStatus(status)} tone={action.tone} />
                <Button
                  size="touch"
                  variant="outline"
                  className="min-w-28 border-input"
                  aria-label={`${action.label} ${name}`}
                  onClick={() => setKitchen({ ...kitchen, [name]: action.next })}
                >
                  {action.label}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {step === 2 && (
        <div className="space-y-4">
          <Stat label="Amount due" value={rs(total)} />
          <div>
            <label className="text-sm font-medium" htmlFor="restaurant-cash">
              Cash received (Rs)
            </label>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Input
                id="restaurant-cash"
                className="h-11 flex-1 basis-32 rounded-control tabular-nums"
                inputMode="decimal"
                maxLength={12}
                value={cash}
                aria-invalid={!!error}
                aria-describedby={error ? 'restaurant-cash-error' : undefined}
                onChange={(event) => setCash(event.target.value)}
              />
              <Button
                variant="outline"
                size="touch"
                className="border-input"
                onClick={() => setCash(formatMoney(total))}
              >
                Exact cash
              </Button>
            </div>
          </div>
          {error ? (
            <p id="restaurant-cash-error" role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : (
            <p
              className="flex justify-between gap-2 border-t border-border-subtle pt-4 text-sm"
              aria-live="polite"
            >
              Change due <strong className="tabular-nums">{change ? rs(change) : '—'}</strong>
            </p>
          )}
        </div>
      )}
      {step === 3 && (
        <>
          <p className="eyebrow">Karahi Khaas · Lahore Gulberg</p>
          <ul className="divide-y divide-border-subtle text-sm tabular-nums">
            {order.map(({ name, price }) => (
              <li key={name} className="flex justify-between gap-2 py-3">
                <span>
                  {quantities[name]} × {name}
                </span>
                <span>{rs(money(price).times(quantities[name]))}</span>
              </li>
            ))}
          </ul>
          <SummaryRows
            rows={[
              ['Subtotal', rs(subtotal)],
              ['Sample tax (16%)', rs(tax)],
              ['Total paid', rs(total)],
            ]}
          />
        </>
      )}
    </Walkthrough>
  );
}
