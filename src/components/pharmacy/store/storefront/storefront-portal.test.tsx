import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import MyPharmacyPage from '@/app/(public)/my-pharmacy/page';
import type { PortalHomeData } from '@/app/(public)/my-pharmacy/portal-home';
import { pharmacyOrderingRouter } from '@/server/routers/pharmacy-ordering';
import { router, type TRPCContext } from '@/server/trpc';

import { Storefront } from './storefront';

vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: () => true,
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: () => null,
  isAuditExcludedPath: () => false,
  recordTrpcAudit: vi.fn(),
  annotateAudit: vi.fn(),
}));

afterEach(() => vi.unstubAllGlobals());

const organizationId = 'fixture-a';
const branchId = 'branch-a';
const app = router({ pharmacyOrdering: pharmacyOrderingRouter });

it('keeps the separate prescription review pharmacist-only and checkout closed after review', async () => {
  const home: PortalHomeData = {
    customer: { displayName: 'Example customer' },
    branchName: 'Example branch',
    currency: 'PKR',
    loyaltyPoints: 0,
    receipts: [],
    khataAccounts: [],
    offers: [],
    raast: null,
    requests: [],
  };
  const request = {
    id: 'request-a',
    kind: 'RX_ORDER',
    status: 'PENDING',
    note: null,
    amountMinor: null,
    decisionNote: null,
    refillSale: null,
    createdAt: '2026-12-01T00:00:00Z',
  } as const;
  const fetchPortal = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/pharmacy/portal/me' && !init?.method)
      return Response.json({ ok: true, home });
    if (
      path === '/api/pharmacy/portal/prescription-upload' &&
      init?.method === 'POST' &&
      init.body instanceof FormData &&
      init.body.get('file') instanceof File
    ) {
      home.requests.push(request);
      return Response.json({ ok: true });
    }
    throw new Error('Unexpected portal request');
  });
  fetchPortal.mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', fetchPortal);

  // Enabled only in this local render. No host, registered route or real session.
  const catalogue = (
    <Storefront
      organizationId={organizationId}
      shop={{ organizationId, enabled: true }}
      catalogue={{
        state: 'ready',
        organizationId,
        currency: 'PKR',
        items: [
          {
            medicineId: 'fixture-medicine',
            packLevelId: 'box',
            productName: 'Example tablets',
            packLabel: 'Box',
            presentation: 'Tablets',
            unitsPerPack: 10,
            availablePacks: 2,
            unitPriceMinor: 5000,
          },
        ],
      }}
    />
  );
  const view = render(catalogue);
  expect(screen.getByText('PKR 50.00')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Open My pharmacy' })).toHaveAttribute(
    'href',
    '/my-pharmacy'
  );
  expect(fetchPortal).not.toHaveBeenCalled();

  // Mount the destination in memory without making a navigation or sending a code.
  const link = screen.getByRole('link', { name: 'Open My pharmacy' });
  link.addEventListener(
    'click',
    (event) => {
      event.preventDefault();
      view.rerender(<MyPharmacyPage />);
    },
    { once: true }
  );
  fireEvent.click(link);
  expect(await screen.findByText('Sign in to your pharmacy')).toBeVisible();
  expect(screen.queryByLabelText('Prescription photo')).toBeNull();

  // A fresh portal mount now receives the synthetic signed-in response.
  view.rerender(<MyPharmacyPage key="signed-in" />);
  const photo = await screen.findByLabelText('Prescription photo');
  fireEvent.change(photo, {
    target: { files: [new File(['fixture'], 'fixture.png', { type: 'image/png' })] },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Send prescription' }));
  expect(await screen.findByText('Waiting for the pharmacy')).toBeVisible();
  expect(fetchPortal).toHaveBeenCalledTimes(4);

  // Exercise the real protected procedure and decision policy against the pending fixture.
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  function staff(capability: 'pharmacy:orders' | 'pharmacy:dispense' | 'pharmacy:counter') {
    const db = {
      user: {
        findUnique: async () => ({
          organizationRole: null,
          permissionOverrides: [{ capability, effect: 'ALLOW' }],
        }),
      },
      pharmacyBranch: { findMany: async () => [{ id: branchId }] },
      pharmacyBranchAssignment: { findFirst: async () => ({ id: 'assignment-a' }) },
      pharmacyCustomerPortalRequest: { findFirst: async () => home.requests[0], updateMany },
      $transaction: (run: (tx: unknown) => unknown) => run(db),
      $queryRaw: async () => [],
    };
    return app.createCaller({
      db,
      entitlements: { organizationId, enabledModules: ['pharmacy-counter'], modules: [] },
      session: {
        expires: 'later',
        user: { id: capability, role: 'EMPLOYEE', status: 'ACTIVE', organizationId },
      },
      organization: { id: organizationId, vertical: 'PHARMACY' },
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    } as unknown as TRPCContext).pharmacyOrdering;
  }
  const input = { branchId, requestId: request.id, decision: 'VERIFY' } as const;
  await expect(staff('pharmacy:orders').portalDecide(input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(staff('pharmacy:counter').portalDecide(input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'KIND_NOT_ALLOWED',
  });
  expect(updateMany).not.toHaveBeenCalled();
  await expect(staff('pharmacy:dispense').portalDecide(input)).resolves.toEqual({
    id: request.id,
    kind: request.kind,
  });
  expect(updateMany).toHaveBeenCalledExactlyOnceWith({
    where: { organizationId, branchId, id: request.id, status: 'PENDING' },
    data: expect.objectContaining({ status: 'VERIFIED', decidedByUserId: 'pharmacy:dispense' }),
  });
  view.rerender(catalogue);
  expect(screen.getByText('Checkout closed')).toBeVisible();
  expect(screen.queryByRole('button')).toBeNull();
  expect(fetchPortal).toHaveBeenCalledTimes(4);
});
