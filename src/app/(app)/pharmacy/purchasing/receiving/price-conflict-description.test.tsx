import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import ReceivingPage from './page';

const caller = vi.hoisted(() => vi.fn());

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/approval-authenticator', () => ({ approvalSecretKindFor: async () => 'PIN' }));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/lib/pharmacy/brand-mix-access', () => ({ readBrandMixAccess: async () => false }));
vi.mock('@/lib/pharmacy/procurement-access', () => ({ actorCanProcure: async () => true }));
vi.mock('../_lib/console', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/console')>()),
  purchasingCaller: caller,
  tenantContext: async () => ({
    session: { user: { id: 'receiver-1' } },
    organization: { timezone: 'Asia/Karachi' },
    entitlements: { organizationId: 'synthetic-org' },
    db: {},
  }),
}));

it.each([
  {
    status: 'OPEN',
    expectedMinor: 25_000,
    observedMinor: 24_850,
    expected: 'PKR 250.00',
    observed: 'PKR 248.50',
  },
  {
    status: 'RESOLVED',
    expectedMinor: 300_099,
    observedMinor: 0,
    expected: 'PKR 3,000.99',
    observed: 'PKR 0.00',
  },
])(
  'formats both saved price-conflict amounts in the $status queue and receipt detail',
  async ({ status, expectedMinor, observedMinor, expected, observed }) => {
    const receiptReference = 'GRN-SYNTHETIC';
    const supplier = {
      id: 'supplier-1',
      name: 'Synthetic distributor',
      eligibility: { orderable: true },
    };
    const receiptDate = new Date('2026-09-03T10:00:00Z');
    const priceConflict = {
      id: 'price-conflict-1',
      kind: 'PRICE_CONFLICT',
      status,
      detail: `Ordered at ${expectedMinor} per pack; invoiced at ${observedMinor}.`,
      expectedMinor,
      observedMinor,
      raisedAt: receiptDate,
      goodsReceiptId: 'receipt-1',
      goodsReceipt: { reference: receiptReference, supplier },
      goodsReceiptLine: { batchNumber: 'LOT-1', medicine: { productName: 'Synthetic item' } },
    };
    const shortage = {
      ...priceConflict,
      id: 'shortage-1',
      kind: 'SHORTAGE',
      detail: 'Ordered 10 units; 8 received so far, short by 2.',
      expectedUnits: 10,
      observedUnits: 8,
      expectedMinor: null,
      observedMinor: null,
    };
    const humanDetail = 'Manual price reference 25000 / 24850';
    const humanConflict = {
      ...priceConflict,
      id: 'manual-1',
      detail: humanDetail,
      expectedMinor: 18,
      observedMinor: 12,
    };
    const exceptions = [priceConflict, shortage, humanConflict];
    caller.mockResolvedValue({
      workspace: async () => ({
        branches: [{ id: 'branch-1', name: 'Synthetic branch', code: 'SYN' }],
        suppliers: [supplier],
        stockLocations: [],
        medicines: [],
        approvers: [],
        procurementApprovers: [],
      }),
      purchaseOrders: async () => [],
      goodsReceipts: async () => [
        {
          id: 'receipt-1',
          reference: receiptReference,
          supplier,
          status: 'POSTED',
          receivedAt: receiptDate,
          supplierInvoiceDate: receiptDate,
          lines: [],
          exceptions,
        },
      ],
      receivingExceptionQueue: async () => exceptions,
      receiptDebitNotes: async () => [],
      lotsFromReceipt: async () => [],
    });

    render(
      await ReceivingPage({
        searchParams: Promise.resolve({
          branch: 'branch-1',
          receipt: 'receipt-1',
          exceptions: status.toLowerCase(),
        }),
      })
    );

    expect(screen.getByRole('heading', { name: /^Match exceptions/ })).toBeVisible();
    const receipt = screen.getByRole('heading', {
      name: 'Exceptions raised by this receipt',
    }).parentElement!;
    const description = `Ordered at ${expected} per pack; invoiced at ${observed}.`;
    expect(screen.getByText(description)).toBeVisible();
    expect(
      screen.getByText(`· expected ${expected}, invoiced ${observed}`, { exact: false })
    ).toBeVisible();
    expect(within(receipt).getByText(`PRICE_CONFLICT · ${status} · ${description}`)).toBeVisible();
    expect(screen.getByText(shortage.detail)).toBeVisible();
    expect(within(receipt).getByText(`SHORTAGE · ${status} · ${shortage.detail}`)).toBeVisible();
    expect(screen.getByText(humanDetail, { exact: true })).toBeVisible();
    expect(within(receipt).getByText(`PRICE_CONFLICT · ${status} · ${humanDetail}`)).toBeVisible();
    expect(screen.queryByText(priceConflict.detail, { exact: false })).not.toBeInTheDocument();
  }
);
