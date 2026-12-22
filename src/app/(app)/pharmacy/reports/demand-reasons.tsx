'use client';

import { useState } from 'react';
import { BusinessChart } from '@/components/dashboard/business-chart';
import { Eyebrow } from '@/components/ui/eyebrow';
import type { PharmacyDemandReason } from '@/generated/prisma/enums';

const descriptions = {
  STOCKOUT: ['Out of stock', 'The branch did not have enough stock to fill the whole request.'],
  NOT_CARRIED: ['Not carried', 'The branch does not normally keep the requested item.'],
  PACK_UNAVAILABLE: [
    'Pack',
    'The requested pack was unavailable. Other pack sizes may have been in stock.',
  ],
  QUARANTINED_OR_EXPIRED: [
    'Held or expired',
    'The stock was set aside or had passed its expiry date.',
  ],
  PRICE_REJECTED: ['Price', 'The customer declined the quoted price.'],
  PRESCRIPTION_RESTRICTION: [
    'Prescription',
    'The request did not meet a prescription requirement.',
  ],
  LICENCE_RESTRICTION: ['Licence', 'A licence requirement prevented supply.'],
  PHARMACIST_RESTRICTION: ['Pharmacist', 'The request did not meet a pharmacist requirement.'],
  SUBSTITUTE_DECLINED: ['Substitute', 'The customer declined the replacement offered.'],
  SEARCH_FAILURE: [
    'Search',
    'The search found no match. Older searches may have been recorded automatically.',
  ],
  SERVICE_FAILURE: [
    'Service record',
    'Service records can include order and refill reservations. They do not always mean a request failed.',
  ],
} satisfies Record<PharmacyDemandReason, [string, string]>;

function requests(count: number) {
  return `${count} ${count === 1 ? 'request' : 'requests'}`;
}

function share(count: number, total: number) {
  const tenths = Math.round((count * 1000) / total);
  if (tenths === 0) return '<0.1%';
  if (tenths === 1000 && count < total) return '>99.9%';
  return `${(tenths / 10).toFixed(1)}%`;
}

export function DemandReasons({
  period,
  reasons,
}: {
  period: string;
  reasons: { reason: PharmacyDemandReason; count: number; groups: number }[];
}) {
  const [selected, setSelected] = useState<string>();
  const total = reasons.reduce((sum, row) => sum + row.count, 0);
  if (!total) return null;

  const current = reasons.find((row) => row.reason === selected) ?? reasons[0];
  const [label, explanation] = descriptions[current.reason];
  const leading = current.count === reasons[0].count;
  const tied = leading && reasons[1]?.count === current.count;
  const points = reasons.map(({ reason, count }) => ({
    key: reason,
    label: descriptions[reason][0],
    value: count,
  }));

  return (
    <section className="mt-5 min-w-0 space-y-3 border-y border-border-subtle py-5 text-sm">
      <div className="space-y-1">
        <h3 className="text-base font-semibold text-text-strong">Requests by reason</h3>
        <p className="text-text-muted">
          Select a bar or a reason in the table to see its share of requests.
        </p>
      </div>
      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_18rem] xl:items-start">
        <div className="group/reasons min-w-0 space-y-3">
          {/* Keep the shared tooltip readable on phones and leave room for table focus rings. */}
          <div className="max-sm:[&_.recharts-default-tooltip]:max-w-32 max-sm:[&_.recharts-default-tooltip]:whitespace-normal! [&_summary]:min-h-11 [&_tbody_th]:p-2 [&_button]:min-h-11">
            <BusinessChart
              title="Requests by reason"
              points={points}
              empty="No recorded requests."
              unitScale={1}
              format={requests}
              onSelect={(point) => setSelected(point.key)}
            />
          </div>
          {/* The chart can skip axis labels. Keep the full bar order visible when collapsed. */}
          <dl className="flex flex-wrap gap-x-4 gap-y-1 text-text-muted group-has-[details[open]]/reasons:hidden">
            {points.map((point) => (
              <div key={point.key} className="flex gap-1">
                <dt>{point.label}</dt>
                <dd className="font-semibold text-text-strong tabular-nums">{point.value}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div
          role="status"
          aria-atomic="true"
          className="min-w-0 space-y-2 rounded-md bg-surface-sunken p-4 text-text-body"
        >
          <Eyebrow>
            {leading && current.reason === selected && 'Selected · '}
            {tied ? 'Tied for most requests' : leading ? 'Most requests' : 'Selected reason'}
          </Eyebrow>
          <p className="text-lg font-semibold text-text-strong">{label}</p>
          <p className="tabular-nums">
            <strong>
              {current.count} of {requests(total)} ({share(current.count, total)})
            </strong>{' '}
            across {current.groups} {current.groups === 1 ? 'group' : 'groups'}.
          </p>
          <p>{explanation}</p>
          <p className="text-xs text-text-muted [overflow-wrap:anywhere]">
            Selected branch · {period}
          </p>
        </div>
      </div>
    </section>
  );
}
