import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../purchasing/_lib/console', () => ({
  tenantContext: async () => ({
    session: { user: { id: 'owner' } },
    entitlements: { organizationId: 'test-org' },
    organization: { id: 'test-org', timezone: 'Asia/Karachi', currency: 'PKR' },
    requestMeta: { ip: null },
    db: {},
  }),
}));
vi.mock('@/lib/abac', () => ({
  can: async () => true,
  subjectFromSession: (user: unknown) => user,
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/server/routers/pharmacy-reports', () => ({
  pharmacyReportsRouter: {
    createCaller: () => ({
      branches: async () => ({ branches: [{ id: 'test-branch', name: 'Test branch' }] }),
    }),
  },
}));
vi.mock('@/server/routers/pharmacy-purchasing', () => {
  const read = async () => ({
    rows: [],
    observedAt: new Date('2026-12-04T20:30:00Z'),
    coverage: 'complete',
    cap: { limit: 50, max: 100 },
    truncated: false,
    snapshot: 'live',
  });
  return {
    pharmacyPurchasingRouter: {
      createCaller: () => ({ purchaseReturns: read, supplierCredits: read }),
    },
  };
});

import Page from './page';

afterEach(cleanup);

it('shows both source observations on the Karachi clock after local midnight', async () => {
  render(
    await Page({
      searchParams: Promise.resolve({
        branch: 'test-branch',
        from: '2026-12-01',
        to: '2026-12-05',
      }),
    })
  );
  expect(screen.getAllByText(/Observed: 5 Dec 2026, 01:30\./)).toHaveLength(2);
  expect(screen.queryByText(/Observed: 2026-12-04T20:30/)).toBeNull();
});
