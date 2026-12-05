import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ObservedDemand } from './observed-demand';
import BranchComparisonPage from './branch-comparison/page';

vi.mock('@/server/trpc', () => ({ createTRPCContext: async () => ({}) }));
vi.mock('@/server/routers/pharmacy-reports', () => ({
  pharmacyReportsRouter: {
    createCaller: () => ({
      branchComparison: async () => ({
        estimateMethod: 'Sum of non-null values recorded on explicit POS unmet-demand events.',
        estimateExclusions: [
          'events without a recorded value',
          'searches without an explicit event',
        ],
        rows: [
          {
            branchId: 'internal_branch_42',
            branchName: 'North Market',
            salesMinor: 210000,
            marginMinor: 17250,
            lostDemandEstimateMinor: null,
            lostDemandRecordedEvents: 1,
            expiryAtRiskMinor: 900,
            khataAgingMinor: 400,
          },
        ],
      }),
    }),
  },
}));

const demand = () =>
  renderToStaticMarkup(
    <ObservedDemand
      report={{
        label: 'Estimate',
        method: 'Explicit POS-10 events grouped by requested item and cause',
        window: { from: new Date('2026-11-01Z'), to: new Date('2026-11-03Z') },
        exclusions: ['searches without an explicit event', 'abandoned carts'],
        confidence: 'observed-events-only',
        rows: (['STOCKOUT', 'NOT_CARRIED', 'PRICE_REJECTED'] as const).map((reason) => ({
          requestedMedicineId: 'internal_medicine_42',
          medicineName: 'Synthetic catalog medicine',
          requestedText: 'private free text',
          reason,
          _count: { _all: 2 },
          _sum: { quantity: 3, estimatedValueMinor: 500, estimatedMarginMinor: null },
        })),
      }}
      failed={false}
      selected
      financial
      timeZone="UTC"
    />
  );

const comparison = async () =>
  renderToStaticMarkup(
    await BranchComparisonPage({
      searchParams: Promise.resolve({ from: '2026-11-01', to: '2026-11-02' }),
    })
  );

it('describes recorded requests without exposing implementation terms or medicine identifiers', () => {
  const html = demand();
  expect(html).toContain('Synthetic catalog medicine');
  expect(html).toContain('Asked for but not in stock');
  expect(html).toContain('We do not keep it');
  expect(html).toContain('Customer declined the price');
  expect(html).not.toMatch(
    /STOCKOUT|NOT_CARRIED|PRICE_REJECTED|POS-10|observed-events-only|internal_medicine_42|private free text/
  );
});

it('compares named branches and describes a single recorded request in plain language', async () => {
  const html = await comparison();
  expect(html).toContain('>Branch</th>');
  expect(html).toContain('North Market');
  expect(html).toContain('(1 request)');
  expect(html).not.toMatch(/non-null|POS unmet-demand|internal_branch_42/);
});
