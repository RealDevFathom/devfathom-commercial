'use client';

import { useState } from 'react';
import { Check, Minus, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import { amountInputError, amountInputToMinor } from '@/lib/money-input';
import { blockReasonFor, planAllocation, type AllocationCandidate } from '@/lib/pharmacy/inventory';
import { formatMinor, formatMinorGrouped } from '@/lib/pharmacy/receipt-number';
import { SummaryRows, Walkthrough, type DemoStep } from './walkthrough';

const steps: readonly DemoStep[] = [
  {
    label: 'Counter',
    title: 'Start a walk-in sale',
    description: 'Choose an over-the-counter product and set the quantity for this bill.',
    tip: 'Search for ORS or try three strips of paracetamol to see how a sale can draw from two batches.',
    action: 'Check batches',
  },
  {
    label: 'Batches',
    title: 'Check the stock allocation',
    description:
      'The counter skips quarantined stock and picks the earliest eligible expiry first.',
    tip: 'Change the quantity from two to three and watch the next batch cover the extra unit.',
    action: 'Take payment',
  },
  {
    label: 'Payment',
    title: 'Take a cash payment',
    description: 'Enter the cash received to see how much change to return.',
    tip: 'Try a smaller amount first. The counter keeps the bill open until the full total is covered.',
    action: 'Complete sale',
  },
  {
    label: 'Receipt',
    title: 'Receipt 0418',
    description: 'Sehat Pharmacy can trace this sale back to each batch on the receipt.',
    tip: 'Compare the units sold with the remaining stock. Only the batches used on this bill changed.',
  },
];

const products = [
  { name: 'Paracetamol', unit: 'strip', priceMinor: 4000, prefix: '24K' },
  { name: 'ORS', unit: 'sachet', priceMinor: 3000, prefix: '12S' },
  { name: 'Vitamin C', unit: 'strip', priceMinor: 12000, prefix: '53V' },
];

// Use the counter's allocation rules on a fixed sample day so the demo never ages out.
const scope = { organizationId: 'sample', branchId: 'counter', at: new Date('2026-12-01') };
const batches = [
  { id: '101', expiryMonth: 1, units: 5, quarantined: true },
  { id: '118', expiryMonth: 3, units: 2, quarantined: false },
  { id: '122', expiryMonth: 7, units: 8, quarantined: false },
];
const candidates: AllocationCandidate[] = batches.map((batch) => ({
  ...scope,
  inventoryLotId: batch.id,
  stockLocationId: 'shelf',
  batchState: batch.quarantined ? 'QUARANTINED' : 'ACTIVE',
  disposition: 'AVAILABLE',
  receivedAt: new Date('2026-11-01'),
  // Printed month is inclusive. The next month starts at this zero-based index.
  expiresAt: new Date(Date.UTC(2027, batch.expiryMonth, 1)),
  availableUnits: batch.units,
}));
const available = candidates.reduce(
  (sum, batch) => sum + (blockReasonFor(batch, scope) ? 0 : batch.availableUnits),
  0
);

function money(minor: number) {
  return `PKR ${formatMinorGrouped(minor)}`;
}

export function PharmacyDemo() {
  const [step, setStep] = useState(0);
  const [query, setQuery] = useState('');
  const [product, setProduct] = useState(products[0]);
  const [quantity, setQuantity] = useState(1);
  const [cash, setCash] = useState('');
  const matches = products.filter((item) =>
    item.name.toLowerCase().includes(query.trim().toLowerCase())
  );
  const { allocations, blocked } = planAllocation({ candidates, requiredUnits: quantity, scope });
  const total = quantity * product.priceMinor;
  const tender = amountInputToMinor(cash);
  const received = tender.status === 'OK' ? tender.minor : 0;
  const change = received - total;
  const error =
    tender.status === 'INVALID'
      ? amountInputError(tender.reason)
      : tender.status === 'OK' && change < 0
        ? `Collect ${money(-change)} more to complete this sale.`
        : undefined;
  const unitLabel = `${product.unit}${quantity === 1 ? '' : 's'}`;

  function updateQuantity(value: number) {
    setQuantity(value);
    setCash('');
  }

  function blockedReason() {
    if (step === 0 && !matches.includes(product)) return 'Choose a result or clear the search.';
    if (step === 2 && (error || tender.status === 'EMPTY')) {
      return 'Enter enough to cover the bill or choose exact cash.';
    }
  }

  return (
    <Walkthrough
      vertical="pharmacy"
      steps={steps}
      step={step}
      onStep={setStep}
      blocked={blockedReason()}
      summaryTitle="Bill 0418"
      summary={
        <SummaryRows
          rows={[
            ['Sale date', '1 Dec 2026'],
            ['Product', product.name],
            ['Quantity', `${quantity} ${unitLabel} × ${money(product.priceMinor)}`],
            ['Total', money(total)],
          ]}
        />
      }
    >
      {step === 0 && (
        <>
          <Label htmlFor="product-search">Search products</Label>
          <div className="relative mt-2 mb-3">
            <Search aria-hidden className="absolute start-3 top-3.5 size-4 text-text-muted" />
            <Input
              id="product-search"
              type="search"
              className="h-11 rounded-control ps-9"
              placeholder="Try ORS"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            {matches.map((item) => (
              <Button
                key={item.name}
                size="touch"
                variant="outline"
                aria-pressed={item === product}
                className="h-auto min-h-11 flex-wrap justify-between gap-2 border-input px-3 py-2 aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken"
                onClick={() => {
                  if (item === product) return;
                  setProduct(item);
                  updateQuantity(1);
                }}
              >
                <span className="flex items-center gap-2">
                  {item === product && <Check aria-hidden />}
                  {item.name}
                </span>
                <span className="font-normal text-text-muted">
                  {money(item.priceMinor)} / {item.unit}
                </span>
              </Button>
            ))}
            {matches.length === 0 && (
              <p role="status" className="py-4 text-sm text-text-muted">
                No products found. Try a shorter name.
              </p>
            )}
          </div>
        </>
      )}
      {step === 1 && (
        <ul className="divide-y divide-border-subtle">
          {batches.map((batch) => {
            const excluded = blocked.some((lot) => lot.inventoryLotId === batch.id);
            const pick = allocations.find((lot) => lot.inventoryLotId === batch.id);
            return (
              <li key={batch.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div>
                  <p className="text-sm font-semibold">
                    Batch {product.prefix}
                    {batch.id}
                  </p>
                  <p className="mt-1 font-mono text-xs text-text-muted">
                    EXP 0{batch.expiryMonth}/27 · {batch.units} on hand
                  </p>
                </div>
                <StatusPill
                  tone={excluded ? 'warning' : pick ? 'success' : 'neutral'}
                  status={excluded ? 'Quarantined' : pick ? `Pick ${pick.units}` : 'Available'}
                />
              </li>
            );
          })}
        </ul>
      )}
      {step < 2 && matches.includes(product) && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-4">
          <span className="text-sm font-medium">Quantity</span>
          <div className="flex items-center gap-2">
            <Button
              size="touch"
              variant="outline"
              className="w-11 border-input"
              aria-label="Decrease quantity"
              disabled={quantity === 1}
              onClick={() => updateQuantity(quantity - 1)}
            >
              <Minus aria-hidden />
            </Button>
            <output
              aria-label="Quantity"
              className="min-w-20 text-center text-sm font-semibold tabular-nums"
            >
              {quantity} {unitLabel}
            </output>
            <Button
              size="touch"
              variant="outline"
              className="w-11 border-input"
              aria-label="Increase quantity"
              disabled={quantity === available}
              onClick={() => updateQuantity(quantity + 1)}
            >
              <Plus aria-hidden />
            </Button>
          </div>
        </div>
      )}
      {step === 2 && (
        <>
          <Stat className="mb-5" label="Amount due" value={money(total)} />
          <Label htmlFor="cash-received">Cash received (PKR)</Label>
          <Input
            id="cash-received"
            className="mt-2 h-11 rounded-control tabular-nums"
            inputMode="decimal"
            maxLength={12}
            value={cash}
            aria-invalid={Boolean(error)}
            aria-describedby="cash-result"
            onChange={(event) => setCash(event.target.value)}
          />
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              size="touch"
              className="border-input"
              variant="outline"
              onClick={() => setCash(formatMinor(total))}
            >
              Exact cash
            </Button>
            <Button
              size="touch"
              className="border-input"
              variant="outline"
              onClick={() => setCash('500')}
            >
              PKR 500
            </Button>
          </div>
          <div
            id="cash-result"
            aria-live="polite"
            className="mt-5 flex flex-wrap justify-between gap-2 border-t border-border-subtle pt-4 text-sm"
          >
            {error ? (
              <span className="text-destructive">{error}</span>
            ) : (
              <>
                Change due
                <strong className="tabular-nums">
                  {tender.status === 'OK' ? money(change) : '—'}
                </strong>
              </>
            )}
          </div>
        </>
      )}
      {step === 3 && (
        <>
          <div className="mb-4 flex items-center justify-between gap-2">
            <strong>Sehat Pharmacy</strong>
            <StatusPill status="Paid" />
          </div>
          <SummaryRows
            rows={[
              ['Cash received', money(received)],
              ['Change returned', money(change)],
              ['Stock remaining', `${available - quantity} of ${available} saleable`],
            ]}
          />
          <ul className="mt-4 space-y-2 border-t border-dashed border-border-strong pt-4 font-mono text-xs">
            {allocations.map(({ inventoryLotId, units }) => (
              <li key={inventoryLotId} className="flex flex-wrap justify-between gap-2">
                <span>
                  Batch {product.prefix}
                  {inventoryLotId}
                </span>
                <span>
                  −{units} {product.unit}
                  {units === 1 ? '' : 's'}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Walkthrough>
  );
}
