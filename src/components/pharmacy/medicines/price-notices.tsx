'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { trpc } from '@/lib/trpc';
import { pharmacyCalendarDay } from '@/lib/pharmacy/business-day';
import type { priceIntelligence, priceOverrides } from '@/lib/pharmacy/pricing';
import { formatUtcInstant } from '@/lib/utc-instant';
import type { listDrapPriceAlerts } from '@/lib/pharmacy/drap-monitoring';
import { officialPriceText } from '@/lib/pharmacy/official-price';

type PriceData = Awaited<ReturnType<typeof priceIntelligence>>;
const PACKS_PER_PAGE = 50;
const PACK_NAMES: ReadonlyMap<string, string> = new Map([
  ['UNIT', 'Single item'],
  ['STRIP', 'Strip'],
  ['BOX', 'Box'],
  ['CARTON', 'Carton'],
]);
const packName = (level: string) => PACK_NAMES.get(level) ?? level;
const money = (minor: number | null) =>
  minor === null
    ? 'Not set'
    : new Intl.NumberFormat('en-PK', {
        style: 'currency',
        currency: 'PKR',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(minor / 100);
const cell = (value: unknown) => {
  const text = value == null ? '' : String(value);
  return `"${(/^[\s]*[=+@-]/.test(text) ? "'" + text : text).replaceAll('"', '""')}"`;
};
const POLICY_SOURCE_LABELS: Readonly<Record<string, string>> = {
  drap: 'DRAP notice',
  manual: 'Manual price',
  supplier: 'Supplier price list',
};

/** 'drap' → 'DRAP notice'; an unknown source reads generically, never as the stored code. */
export const policySourceLabel = (source: string) => POLICY_SOURCE_LABELS[source] ?? 'Other source';

/** DEV-803: a proposal that was pending and can no longer be confirmed was never applied. */
const isNeverApplied = (status: string | null | undefined) =>
  status === 'PROPOSED' || status === 'NOT_APPLIED';

export function pricesCsv(data: PriceData) {
  const header = [
    'Medicine',
    'Aliases',
    'Presentation',
    'Pack',
    'Units per pack',
    'Policy source',
    'Effective date',
    'Current confirmed MRP PKR',
    'Current selling PKR',
    'Variance PKR',
    'Variance %',
    'Derived unit MRP PKR',
    'Derived unit selling PKR',
  ];
  const amount = (v: number | null) => (v === null ? null : v / 100);
  return (
    '\uFEFF' +
    [
      header,
      ...data.packRows.map((r) => [
        r.medicine,
        r.aliases.join(' / '),
        r.presentation,
        r.packLevel,
        r.units,
        r.source,
        r.effectiveDate.toISOString(),
        amount(r.confirmedMrpMinor),
        amount(r.sellingPriceMinor),
        amount(r.amountMinor),
        r.percent,
        amount(r.mrpUnitMinor),
        amount(r.sellingUnitMinor),
      ]),
    ]
      .map((row) => row.map(cell).join(','))
      .join('\r\n')
  );
}

export function PriceNoticesView({
  data,
  loading,
  error,
  forbidden,
  onRetry,
  timeZone,
}: {
  data?: PriceData;
  /** DEV-943: the organisation zone; a price policy's start reads as the shop's day. */
  timeZone?: string | null;
  loading?: boolean;
  error?: boolean;
  forbidden?: boolean;
  onRetry: () => void;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  if (forbidden)
    return (
      <SectionCard title="You cannot open price notices" titleLevel={2}>
        <p role="alert">You cannot open price notices. Ask the owner.</p>
        <Link href="/pharmacy/counter" className={`${buttonVariants({ variant: 'outline' })} mt-4`}>
          Back to the Counter
        </Link>
      </SectionCard>
    );
  if (loading)
    return (
      <SectionCard title="Loading price notices" titleLevel={2}>
        <p role="status">Loading presentation mappings and current pack policies…</p>
      </SectionCard>
    );
  if (error || !data)
    return (
      <SectionCard title="Price notices unavailable" titleLevel={2}>
        <p role="alert">Could not load price policies. Retry to see current pack prices.</p>
        <Button variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </SectionCard>
    );
  const mapping = data.rows.filter((r) => r.status === 'NEEDS_MAPPING');
  const neverApplied = data.rows.filter((r) => isNeverApplied(r.proposalStatus));
  const mapped = data.rows.filter((r) => r.status !== 'NEEDS_MAPPING');
  const searchTerm = search.trim().toLowerCase();
  const matchingPacks = searchTerm
    ? data.packRows.filter((row) =>
        [row.medicine, ...row.aliases, row.presentation, packName(row.packLevel)].some((value) =>
          value.toLowerCase().includes(searchTerm)
        )
      )
    : data.packRows;
  const lastPage = Math.max(1, Math.ceil(matchingPacks.length / PACKS_PER_PAGE));
  const currentPage = Math.min(page, lastPage);
  const start = (currentPage - 1) * PACKS_PER_PAGE;
  const pageRows = matchingPacks.slice(start, start + PACKS_PER_PAGE);
  const exportCsv = () => {
    const url = URL.createObjectURL(
      new Blob([pricesCsv(data)], { type: 'text/csv;charset=utf-8;' })
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'medicine-pack-prices.csv';
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="min-w-0 space-y-6">
      {!!neverApplied.length && (
        <SectionCard title={`Never applied (${neverApplied.length})`} titleLevel={2}>
          <div role="status">
            <p className="mb-3 text-sm text-text-muted">
              These DRAP price proposals were still pending and can no longer be confirmed. They
              were never applied: no price changed. Set the pack price yourself from the MRP printed
              on the pack if you need it.
            </p>
            <ul
              className="divide-y divide-border-subtle"
              aria-label="Price proposals never applied"
            >
              {neverApplied.map((r) => (
                <li key={r.id} className="py-2">
                  <span className="font-medium">{r.medicine}</span>
                  <span className="text-text-muted">
                    {' '}
                    · {r.reference} · {r.presentation} / {packName(r.packLevel)}
                    {r.status === 'NEEDS_MAPPING' && ' · Needs mapping'}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </SectionCard>
      )}
      <SectionCard title="Current pack prices" titleLevel={2}>
        <p className="mb-4 text-sm text-text-muted">
          Compare the selling price with the confirmed maximum retail price (MRP) for each pack.
          Scheduled prices appear here when they take effect.
        </p>
        {data.packRows.length > 0 && (
          <label className="mb-4 block max-w-sm space-y-2 text-sm font-medium">
            <span className="block">Search medicines</span>
            <Input
              type="search"
              className="min-h-11 rounded-control"
              placeholder="Name, alias, presentation or pack"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
            />
          </label>
        )}
        {!data.packRows.length ? (
          <p>No current pack prices.</p>
        ) : !pageRows.length ? (
          <p role="status">No medicines match your search.</p>
        ) : (
          <>
            <div
              tabIndex={0}
              role="region"
              aria-label="Current organization pack price variance, PKR"
              className="max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <table className="w-full text-sm">
                <caption className="sr-only">Current pack variance, PKR</caption>
                <thead className="border-b border-border-default text-left font-mono text-xs tracking-wide text-text-muted uppercase">
                  <tr>
                    {[
                      'Medicine / presentation',
                      'Pack',
                      'Source / start date',
                      'Confirmed MRP',
                      'Selling price',
                      'Price difference',
                    ].map((h, index) => (
                      <th key={h} scope="col" className={index >= 3 ? 'p-3 text-right' : 'p-3'}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((r) => (
                    <tr
                      key={r.id}
                      className="border-b border-border-subtle hover:bg-surface-sunken"
                    >
                      <td className="p-3">
                        <span className="font-medium">{r.medicine}</span>
                        <div dir="auto">{r.aliases.join(' / ')}</div>
                        <div className="text-text-muted">{r.presentation}</div>
                      </td>
                      <td className="min-w-36 p-3">
                        {packName(r.packLevel)}
                        <div className="text-text-muted">
                          {r.packConversion?.label ??
                            (r.units === null
                              ? 'Pack size not set'
                              : `${r.units} ${r.units === 1 ? 'item' : 'items'}`)}
                        </div>
                      </td>
                      <td className="p-3">
                        {policySourceLabel(r.source)}
                        <div className="whitespace-nowrap text-text-muted">
                          {pharmacyCalendarDay(timeZone, r.effectiveDate)}
                        </div>
                      </td>
                      <td className="p-3 text-right tabular-nums">
                        {money(r.confirmedMrpMinor)}
                        {r.units !== null && r.units > 1 && r.mrpUnitMinor !== null && (
                          <div className="whitespace-nowrap text-xs text-text-muted">
                            {money(r.mrpUnitMinor)} per {r.packConversion?.item ?? 'item'}
                          </div>
                        )}
                      </td>
                      <td className="p-3 text-right tabular-nums">
                        {money(r.sellingPriceMinor)}
                        {r.units !== null && r.units > 1 && r.sellingUnitMinor !== null && (
                          <div className="whitespace-nowrap text-xs text-text-muted">
                            {money(r.sellingUnitMinor)} per {r.packConversion?.item ?? 'item'}
                          </div>
                        )}
                      </td>
                      <td className="p-3 text-right tabular-nums">
                        {r.amountMinor === null ? '—' : money(r.amountMinor)}
                        <div>{r.percent === null ? '—' : `${r.percent.toFixed(2)}%`}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <p aria-live="polite" className="text-sm text-text-muted">
                Showing {start + 1}–{start + pageRows.length} of {matchingPacks.length}{' '}
                {matchingPacks.length === 1 ? 'pack' : 'packs'}
              </p>
              {lastPage > 1 && (
                <nav aria-label="Pack price pages" className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={currentPage === 1}
                    onClick={() => setPage(currentPage - 1)}
                  >
                    Previous page
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={currentPage === lastPage}
                    onClick={() => setPage(currentPage + 1)}
                  >
                    Next page
                  </Button>
                </nav>
              )}
            </div>
          </>
        )}
      </SectionCard>
      <SectionCard title="Earlier DRAP price notices" titleLevel={2}>
        <p className="mb-4 text-sm text-text-muted">
          Current prices as of {formatUtcInstant(data.asOf)}. DRAP notices are for information only
          and never change a price: set pack prices yourself from the MRP printed on the pack.
          Earlier notices stay here unchanged as history. Variance = selling − confirmed MRP for the
          same pack.
        </p>
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <Button variant="outline" disabled={!data.packRows.length} onClick={exportCsv}>
            Export CSV
          </Button>
        </div>
        {!data.rows.length && (
          <p role="status">
            No DRAP price notices. New DRAP notices appear under Official price changes, for
            information only.
          </p>
        )}
        {!!mapped.length && (
          <div
            tabIndex={0}
            role="region"
            aria-label="Mapped DRAP pack price notices, PKR"
            className="max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <table className="w-full text-sm">
              <caption className="sr-only">Mapped pack price notices, PKR</caption>
              <thead className="border-b border-border-default text-left font-mono text-xs tracking-wide text-text-muted uppercase">
                <tr>
                  {[
                    'Medicine / presentation',
                    'Notice / effective',
                    'Pack',
                    'Official price',
                    'Status',
                  ].map((h) => (
                    <th key={h} scope="col" className="p-3">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {mapped.map((r) => (
                  <tr key={r.id} className="border-b border-border-subtle hover:bg-surface-sunken">
                    <td className="p-3">
                      <span className="font-medium">{r.medicine}</span>
                      <div dir="auto">{r.aliases.join(' / ')}</div>
                      <div className="text-text-muted">{r.presentation}</div>
                    </td>
                    <td className="p-3">
                      {r.reference}
                      <div className="whitespace-nowrap text-text-muted">
                        {/* DEV-943: a DRAP notice's effective date is the regulator's calendar
                            date (stored as that date's UTC midnight), not an instant: read as
                            is, it matches the official-price sentence on this row. */}
                        {r.effectiveDate?.toISOString().slice(0, 10)}
                      </div>
                    </td>
                    <td className="p-3">
                      {packName(r.packLevel)}
                      {r.units !== null && (
                        <div className="text-text-muted">
                          {r.units} {r.units === 1 ? 'item' : 'items'}
                        </div>
                      )}
                    </td>
                    <td className="p-3 tabular-nums">
                      {r.effectiveDate && r.notifiedMrpMinor !== null
                        ? officialPriceText({
                            effectiveDate: r.effectiveDate,
                            notifiedPriceMinor: r.notifiedMrpMinor,
                          })
                        : money(r.notifiedMrpMinor)}
                    </td>
                    <td className="p-3">
                      {/* Confirmed before DEV-693: kept as history, never re-applied. */}
                      <StatusPill
                        status={
                          r.status === 'CONFIRMED'
                            ? 'confirmed'
                            : isNeverApplied(r.proposalStatus)
                              ? 'review'
                              : 'info'
                        }
                        label={
                          r.status === 'CONFIRMED'
                            ? 'Applied earlier'
                            : isNeverApplied(r.proposalStatus)
                              ? 'Never applied'
                              : 'Information only'
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
      <SectionCard title={`Needs mapping (${mapping.length})`} titleLevel={2}>
        <p className="mb-3 text-sm text-text-muted">
          These notices name a presentation or pack the catalog cannot match exactly. Like every
          DRAP notice they are information only. Review catalog mapping with an administrator. Keep
          the original source reference and payload unchanged.
        </p>
        {!mapping.length ? (
          <p>No notices need mapping.</p>
        ) : (
          <ul className="divide-y divide-border-subtle">
            {mapping.map((r) => (
              <li key={r.id} className="py-3">
                <span className="font-medium">
                  {r.reference} — {r.medicine}
                </span>
                <p>
                  {r.presentation} / {packName(r.packLevel)}
                </p>
                <StatusPill status="blocked" label="Needs mapping" />
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}

export function PriceOverridesView({
  data,
  loading,
  error,
  forbidden,
  onRetry,
  timeZone,
}: {
  data?: Awaited<ReturnType<typeof priceOverrides>>;
  /** DEV-943: the organisation zone; an override's start reads as the shop's day. */
  timeZone?: string | null;
  loading?: boolean;
  error?: boolean;
  forbidden?: boolean;
  onRetry: () => void;
}) {
  return (
    <SectionCard title="Preserved branch overrides" titleLevel={2}>
      {forbidden ? (
        <p>Administrator access is required to view branch overrides.</p>
      ) : loading ? (
        <p role="status">Loading branch overrides…</p>
      ) : error || !data ? (
        <div>
          <p role="alert">Could not load branch overrides.</p>
          <Button variant="outline" onClick={onRetry}>
            Retry overrides
          </Button>
        </div>
      ) : !data.length ? (
        <p>No branch overrides.</p>
      ) : (
        <>
          <p className="mb-4 text-sm text-text-muted">
            Override versions retain their prices. Review flags compare each version with the latest
            organization policy, including scheduled changes.
          </p>
          <div
            tabIndex={0}
            role="region"
            aria-label="Preserved branch override versions, PKR"
            className="max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <table className="w-full text-sm">
              <caption className="sr-only">Preserved branch override versions, PKR</caption>
              <thead className="border-b border-border-default text-left font-mono text-xs tracking-wide text-text-muted uppercase">
                <tr>
                  {[
                    'Branch',
                    'Medicine / presentation / pack',
                    'Effective',
                    'Override MRP',
                    'Override selling',
                    'Review',
                  ].map((h) => (
                    <th key={h} scope="col" className="p-3">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.map((r) => (
                  <tr key={r.id} className="border-b border-border-subtle hover:bg-surface-sunken">
                    <td className="p-3">{r.branchName}</td>
                    <td className="p-3">
                      {r.medicine}
                      <div className="text-text-muted">
                        {r.presentation} / {packName(r.packLevel)}
                      </div>
                    </td>
                    <td className="whitespace-nowrap p-3">
                      {pharmacyCalendarDay(timeZone, r.effectiveFrom)}
                    </td>
                    <td className="p-3 text-right tabular-nums">{money(r.mrpMinor)}</td>
                    <td className="p-3 text-right tabular-nums">{money(r.sellingPriceMinor)}</td>
                    <td className="p-3">
                      <StatusPill
                        status={r.needsReview ? 'review' : 'confirmed'}
                        label={r.needsReview ? 'Needs review' : 'Reviewed'}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </SectionCard>
  );
}

type PriceAlert = Awaited<ReturnType<typeof listDrapPriceAlerts>>[number];

export function DrapPriceAlertsView({
  alerts,
  loading,
  error,
  forbidden,
  pendingId,
  mutationError,
  onRetry,
  onDismiss,
}: {
  alerts?: PriceAlert[];
  loading?: boolean;
  error?: boolean;
  forbidden?: boolean;
  pendingId?: string | null;
  mutationError?: string;
  onRetry: () => void;
  onDismiss: (id: string) => void;
}) {
  return (
    <SectionCard title="Official price changes" titleLevel={2}>
      <p className="mb-4 text-sm text-text-muted">
        DRAP has set a new MRP for these medicines. This is for information only: nothing here
        changes a price. Keep selling at the price printed on the pack in hand and set prices
        yourself.
      </p>
      {forbidden ? (
        <p>Pharmacy safety access is required to see official price changes.</p>
      ) : loading ? (
        <p>Loading official price changes…</p>
      ) : error || !alerts ? (
        <div className="space-y-3">
          <p role="alert">Could not load official price changes.</p>
          <Button variant="outline" onClick={onRetry}>
            Retry official prices
          </Button>
        </div>
      ) : !alerts.length ? (
        <p>No official price changes to review.</p>
      ) : (
        <ul className="divide-y divide-border-subtle" aria-label="Official price changes">
          {alerts.map((alert) => (
            <li
              key={alert.id}
              className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <p className="font-medium">{alert.medicine}</p>
                <p className="tabular-nums">{officialPriceText(alert)}</p>
                <p className="text-sm text-text-muted">
                  {[
                    alert.sourceReference,
                    alert.presentation,
                    alert.packLevel && packName(alert.packLevel),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
              <Button
                variant="outline"
                disabled={!!pendingId}
                aria-label={`Dismiss official price change for ${alert.medicine}`}
                onClick={() => onDismiss(alert.id)}
              >
                {pendingId === alert.id ? 'Dismissing…' : 'Dismiss'}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {mutationError && (
        <p role="alert" className="mt-3 text-destructive">
          {mutationError}
        </p>
      )}
    </SectionCard>
  );
}

export function PriceNotices() {
  const query = trpc.pharmacyMedicine.priceNotices.useQuery();
  const overrides = trpc.pharmacyMedicine.priceOverrides.useQuery(
    {},
    { retry: false, enabled: !!query.data }
  );
  const alerts = trpc.pharmacyMedicine.drapPriceAlerts.useQuery(undefined, {
    retry: false,
    enabled: !!query.data,
  });
  const dismiss = trpc.pharmacyMedicine.dismissDrapPriceAlert.useMutation();
  return (
    <div className="min-w-0 space-y-6">
      {query.data && (
        <DrapPriceAlertsView
          alerts={alerts.data}
          loading={alerts.isLoading}
          error={alerts.isError}
          forbidden={
            alerts.error?.data?.code === 'FORBIDDEN' || alerts.error?.data?.code === 'UNAUTHORIZED'
          }
          pendingId={dismiss.isPending ? (dismiss.variables?.alertId ?? null) : null}
          mutationError={dismiss.error?.message}
          onRetry={() => void alerts.refetch()}
          onDismiss={(alertId) =>
            dismiss.mutate({ alertId }, { onSettled: () => void alerts.refetch() })
          }
        />
      )}
      <PriceNoticesView
        data={query.data}
        timeZone={query.data?.timezone}
        loading={query.isLoading}
        error={query.isError}
        forbidden={
          query.error?.data?.code === 'FORBIDDEN' || query.error?.data?.code === 'UNAUTHORIZED'
        }
        onRetry={() => void query.refetch()}
      />
      {query.data && (
        <PriceOverridesView
          data={overrides.data}
          timeZone={query.data.timezone}
          loading={overrides.isLoading}
          error={overrides.isError}
          forbidden={
            overrides.error?.data?.code === 'FORBIDDEN' ||
            overrides.error?.data?.code === 'UNAUTHORIZED'
          }
          onRetry={() => void overrides.refetch()}
        />
      )}
    </div>
  );
}
