'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, RotateCcw, Sparkles } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import { amountInputToMinor, amountInputError } from '@/lib/money-input';
import { checkPharmacyCashClose } from '@/lib/pharmacy/cash-close-check';

const drawers = [
  { id: '1', label: 'Counter 1', expectedMinor: 3840000, original: '36900', recount: '38400' },
  { id: '2', label: 'Counter 2', expectedMinor: 2160000, original: '23100', recount: '21600' },
];
const money = (minor: number) =>
  'PKR ' + (minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });

function readCount(raw: string) {
  const result = amountInputToMinor(raw);
  if (result.status === 'EMPTY') return { error: 'Enter the cash counted in this drawer.' };
  if (result.status === 'INVALID') return { error: amountInputError(result.reason) };
  if (result.minor > 2147483647) return { error: amountInputError('TOO_LARGE') };
  return { minor: result.minor };
}

export function CashCheck() {
  const [counts, setCounts] = useState(drawers.map((d) => d.original));
  const [checked, setChecked] = useState(false);
  const [recount, setRecount] = useState(false);
  const values = counts.map(readCount);
  const invalid = values.some((value) => value.error);
  // Use the same per-drawer policy as Ask Fathom. An exact match and an
  // amount below the alert threshold are different outcomes.
  const result =
    checked && !invalid
      ? checkPharmacyCashClose({
          businessDate: '2026-12-24',
          currency: 'PKR',
          close: null,
          grossSalesMinor: 8200000,
          completedSales: 98,
          voids: [],
          refunds: [
            {
              id: 'sample-refund',
              saleId: 'sample-sale',
              actorId: 'cashier',
              amountMinor: 200000,
              matchedReturn: true,
            },
          ],
          drawers: drawers.map(({ id, label, expectedMinor }, i) => ({
            id,
            label,
            expectedMinor,
            countedMinor: values[i].minor ?? null,
          })),
        })
      : null;
  const matches = drawers.every((d, i) => values[i].minor === d.expectedMinor);

  return (
    <div className="mx-auto max-w-[1240px] px-4 py-5 sm:px-8 sm:py-7">
      <Link
        href="/demo?workspace=assistant"
        className={buttonVariants({ variant: 'ghost', size: 'touch', className: 'mb-4' })}
      >
        <ArrowLeft aria-hidden /> Ask Fathom demos
      </Link>
      <PageHeader
        eyebrow="Pharmacy / Interactive example"
        heading="Can a balanced till hide a mistake?"
        description="Run the cash checks used by Ask Fathom, compare the two drawers and check the signed recount. This example runs locally with sample numbers."
        showMarker={false}
        className="mb-5 border-0 pb-0"
      />
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <SectionCard title="Check the drawer counts" eyebrow="Gulberg · 24 Dec 2026">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setChecked(true);
            }}
          >
            <p className="mb-4 text-text-body">
              Start with the two recorded counts or enter your own. The branch expects PKR 60,000 in
              cash.
            </p>
            {drawers.map((drawer, i) => (
              <div key={drawer.id} className="space-y-2 border-t border-border-subtle py-4">
                <label
                  className="flex flex-wrap justify-between gap-1 text-sm font-semibold"
                  htmlFor={'count-' + i}
                >
                  {drawer.label} · Counted cash
                  <span className="font-normal text-text-muted">
                    Expected {money(drawer.expectedMinor)}
                  </span>
                </label>
                <Input
                  id={'count-' + i}
                  inputMode="decimal"
                  className="h-11 tabular-nums"
                  value={counts[i]}
                  aria-invalid={!!values[i].error}
                  aria-describedby={values[i].error ? 'error-' + i : undefined}
                  onChange={(event) => {
                    setChecked(false);
                    setCounts(counts.map((v, j) => (i === j ? event.target.value : v)));
                  }}
                />
                {values[i].error && (
                  <p id={'error-' + i} className="text-sm text-destructive">
                    {values[i].error}
                  </p>
                )}
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <Button size="touch" type="submit" disabled={invalid}>
                <Sparkles aria-hidden /> Check both drawers
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="touch"
                onClick={() => {
                  setChecked(false);
                  setRecount(false);
                  setCounts(drawers.map((d) => d.original));
                }}
              >
                <RotateCcw aria-hidden /> Reset example
              </Button>
            </div>
          </form>
        </SectionCard>
        <SectionCard
          title="Cash-close report"
          eyebrow="Preview · Day still open"
          actions={
            result && (
              <StatusPill
                tone={matches ? 'success' : 'warning'}
                status={matches ? 'Reconciled' : 'Review counts'}
              />
            )
          }
        >
          <div aria-live="polite" className="space-y-4">
            {!result ? (
              <p>
                Choose Check both drawers to compare the total with each individual count. No
                figures will be posted.
              </p>
            ) : (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Stat
                    label="Cash counted"
                    valueClassName="text-2xl"
                    value={money(result.totals.cashCountedMinor!)}
                  />
                  <Stat
                    label="Net difference"
                    valueClassName="text-2xl"
                    value={money(result.totals.cashVarianceMinor!)}
                  />
                </div>
                <p className="font-semibold">
                  {matches
                    ? 'Both drawers match their expected cash.'
                    : result.totals.cashVarianceMinor === 0
                      ? 'The branch balances, but the two drawers do not.'
                      : 'The branch cash total differs from the expected amount.'}
                </p>
                {result.findings.map((finding) => (
                  <p
                    className="border-l-2 border-warning pl-3 text-text-body"
                    key={finding.kind + finding.subject.drawerSessionId}
                  >
                    {finding.explanation}
                  </p>
                ))}
                {!matches && result.findings.length === 0 && (
                  <p>
                    The difference is below the alert threshold. Check the counts before closing.
                  </p>
                )}
                {matches && (
                  <p>
                    The owner can now review the rest of the day-close checklist. This example
                    leaves the business day open.
                  </p>
                )}
              </>
            )}
          </div>
          {result && !matches && !recount && (
            <Button
              size="touch"
              variant="outline"
              className="mt-4"
              onClick={() => setRecount(true)}
            >
              Review signed recount <ArrowRight aria-hidden />
            </Button>
          )}
          {recount && !matches && (
            <div className="mt-4 space-y-3 border-t border-border-subtle pt-4">
              <p className="font-semibold">Signed recount</p>
              <p>
                Staff counted each drawer again and recorded PKR 38,400 for Counter 1 and PKR 21,600
                for Counter 2. Compare those figures with the first count.
              </p>
              <Button
                variant="outline"
                size="touch"
                onClick={() => {
                  setCounts(drawers.map((d) => d.recount));
                  setChecked(true);
                }}
              >
                Check verified amounts
              </Button>
            </div>
          )}
          <Link
            href="/demo/pharmacy?tour=drawer-check"
            className={buttonVariants({ variant: 'link', size: 'touch', className: 'mt-4 px-0' })}
          >
            See the Ask Fathom conversation <ArrowRight aria-hidden />
          </Link>
        </SectionCard>
      </div>
    </div>
  );
}
