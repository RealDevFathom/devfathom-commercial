import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import type { demandAggregate } from '@/lib/pharmacy/sales';
import { workspaceZoneLabel } from '@/lib/timezone';
import { pharmacyCalendarDay, shiftPharmacyDay } from '@/lib/pharmacy/business-day';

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
  SERVICE_FAILURE: 'Request could not be completed',
} satisfies Record<Demand['rows'][number]['reason'], string>;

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
  const events = report?.rows.reduce((total, row) => total + row._count._all, 0) ?? 0;
  const stockouts = report?.rows.filter((row) => row.reason === 'STOCKOUT') ?? [];
  return (
    <SectionCard title="Medicines customers asked for" titleLevel={2}>
      {!report ? (
        <p className="text-sm text-text-muted" role={failed ? 'alert' : 'status'}>
          {failed
            ? 'Demand unavailable. Access or the selected period could not be verified; retry.'
            : selected
              ? 'Demand unavailable for this branch or date range.'
              : 'Choose one authorized branch to view recorded customer requests.'}
        </p>
      ) : (
        <>
          <p className="mb-4 text-sm text-text-muted">
            Explicit recorded requests, not unique customers or total market demand. Selected
            branch; event dates {pharmacyCalendarDay(timeZone, report.window.from)} to{' '}
            {shiftPharmacyDay(pharmacyCalendarDay(timeZone, report.window.to), -1)} in{' '}
            {workspaceZoneLabel(timeZone)}. Supplier, ingredient and batch filters do not apply.
            Events may subsequently be recovered; this is not an open backlog.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Stat label="Requests recorded" value={events} />
            <Stat
              label="Times out of stock"
              value={stockouts.reduce((n, row) => n + row._count._all, 0)}
            />
          </div>
          {!events ? (
            <p className="mt-3 text-sm text-text-muted">
              No recorded events. This does not prove no unmet demand.
            </p>
          ) : null}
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
            Showing up to 10 groups by item and reason. The totals count all requests staff recorded
            at the counter. Pack sizes have not been checked, so units are not added across items.
            Estimates add up the values staff recorded, leaving out requests without a value.
            Estimate coverage is unknown. These are not sales or actual losses. Searches without a
            recorded request and abandoned carts are not counted.
          </p>
        </>
      )}
    </SectionCard>
  );
}
