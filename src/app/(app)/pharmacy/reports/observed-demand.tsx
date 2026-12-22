import 'server-only';

import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import type { demandAggregate } from '@/lib/pharmacy/sales';
import { workspaceZoneLabel } from '@/lib/timezone';
import { pharmacyCalendarDay, shiftPharmacyDay } from '@/lib/pharmacy/business-day';
import { DemandReasons } from './demand-reasons';

type Demand = Awaited<ReturnType<typeof demandAggregate>>;

const reasonLabels = {
  STOCKOUT: 'Asked for but not in stock',
  NOT_CARRIED: 'We do not keep it',
  PACK_UNAVAILABLE: 'Requested pack not available',
  QUARANTINED_OR_EXPIRED: 'Stock set aside or expired',
  PRICE_REJECTED: 'Customer declined the price',
  PRESCRIPTION_RESTRICTION: 'Prescription requirement not met',
  LICENCE_RESTRICTION: 'Licence requirement not met',
  PHARMACIST_RESTRICTION: 'Pharmacist requirement not met',
  SUBSTITUTE_DECLINED: 'Customer declined the replacement',
  SEARCH_FAILURE: 'Item not found in search',
  SERVICE_FAILURE: 'Service record',
} satisfies Record<Demand['rows'][number]['reason'], string>;

function demandPeriod(window: Demand['window'], timeZone: string | null | undefined) {
  const from = pharmacyCalendarDay(timeZone, window.from);
  const through = shiftPharmacyDay(pharmacyCalendarDay(timeZone, window.to), -1);
  return `${from} to ${through} in ${workspaceZoneLabel(timeZone)}`;
}

function summarizeReasons(rows: Demand['rows']) {
  // Start in label order so equal counts stay in the same order across reports.
  const keys = Object.keys(reasonLabels) as (keyof typeof reasonLabels)[];
  const totals = new Map(keys.map((reason) => [reason, { reason, count: 0, groups: 0 }]));
  for (const { reason, _count } of rows) {
    const total = totals.get(reason);
    if (total) {
      total.count += _count._all;
      total.groups++;
    }
  }
  return [...totals.values()].filter(({ count }) => count > 0).sort((a, b) => b.count - a.count);
}

export function ObservedDemand({
  report,
  failed,
  selected,
  financial,
  timeZone,
}: {
  report: Demand | null;
  failed: boolean;
  selected: boolean;
  financial: boolean;
  timeZone: string | null | undefined;
}) {
  const reasons = report ? summarizeReasons(report.rows) : [];
  const events = reasons.reduce((total, row) => total + row.count, 0);
  const stockouts = reasons.find((row) => row.reason === 'STOCKOUT')?.count ?? 0;
  const period = report ? demandPeriod(report.window, timeZone) : '';
  return (
    <SectionCard title="Medicines customers asked for" titleLevel={2}>
      {!report ? (
        <p className="text-sm text-text-muted" role={failed ? 'alert' : 'status'}>
          {failed
            ? 'Demand unavailable. Access or the selected period could not be verified. Try again.'
            : selected
              ? 'Demand unavailable for this branch or date range.'
              : 'Choose one authorized branch to view recorded customer requests.'}
        </p>
      ) : (
        <>
          <p className="mb-4 text-sm text-text-muted">
            Selected branch, event dates {period}. Supplier, ingredient and batch filters do not
            apply. Older searches with no match may have been recorded automatically and can make
            demand look higher. Purchasing advice skips records marked as automatic searches with an
            unknown outcome.
            {reasons.some((row) => row.reason === 'SERVICE_FAILURE') &&
              ' Reserving stock for one order or refill can add several service records.'}
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Stat label="Requests recorded" value={events} />
            <Stat label="Times out of stock" value={stockouts} />
          </div>
          {!events ? (
            <p className="mt-3 text-sm text-text-muted">
              No recorded events. This does not prove no unmet demand.
            </p>
          ) : (
            <>
              <DemandReasons key={period} period={period} reasons={reasons} />
              <h3 className="mt-5 text-base font-semibold text-text-strong">
                Top groups by request count
              </h3>
            </>
          )}
          <ul className="mt-4 divide-y divide-border-subtle text-sm text-text-body">
            {report.rows.slice(0, 10).map((row, index) => {
              const count = row._count._all;
              return (
                <li key={index} className="space-y-2 py-3">
                  <p className="break-words font-medium text-text-strong">
                    {row.medicineName ?? 'Unidentified item'}
                    {' · '}
                    {reasonLabels[row.reason]}
                  </p>
                  <div className="flex flex-wrap gap-x-6 gap-y-2 tabular-nums">
                    <span>
                      {count} {count === 1 ? 'request' : 'requests'}
                    </span>
                    <span>{row._sum.quantity ?? 'Unknown'} requested units</span>
                    {financial ? (
                      <span>
                        estimated value{' '}
                        {row._sum.estimatedValueMinor == null
                          ? 'unavailable'
                          : `${(row._sum.estimatedValueMinor / 100).toFixed(2)} (currency unknown)`}
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="mt-4 text-sm text-text-muted">
            Showing up to 10 groups with the most records by item and reason, including unidentified
            items. Totals count records across all groups, not unique customers or total market
            demand. Some requests may have been filled later. This is not an open backlog.
            Unrecorded searches and abandoned carts are excluded. Pack sizes have not been checked,
            so units are not added across items. Estimates sum only recorded values. Estimate
            coverage is unknown. These figures do not show sales or actual losses.
          </p>
        </>
      )}
    </SectionCard>
  );
}
