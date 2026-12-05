import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WahaDeliveryNotice } from './waha-delivery-notice';

const query = vi.hoisted(() => vi.fn());
const context = vi.hoisted(() => ({ userOrg: 'fixture' }));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({
    organization: { id: 'fixture', vertical: 'PHARMACY', isDemo: false },
    session: { user: { organizationId: context.userOrg } },
    entitlements: {},
    db: { $queryRaw: query },
  }),
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
it('opens the specific expired receipt in the authorized counter print flow', async () => {
  query.mockResolvedValue([
    { outcome: 'WAHA_RECEIPT_EXPIRED', receiptNumber: 42, saleId: 'sale-a', branchId: 'branch-a' },
  ]);
  render(await WahaDeliveryNotice());
  expect(screen.getByRole('link', { name: 'Open receipt #42 to print' })).toHaveAttribute(
    'href',
    '/pharmacy/counter?orderSaleId=sale-a&branchId=branch-a'
  );
});
it('does not look up notices for a different business', async () => {
  query.mockClear();
  context.userOrg = 'other';
  try {
    expect(await WahaDeliveryNotice()).toBeNull();
    expect(query).not.toHaveBeenCalled();
  } finally {
    context.userOrg = 'fixture';
  }
});

it.each([
  ['RESTRICTED', 'WAHA_RESTRICTED', /WhatsApp has restricted the pharmacy number/],
  ['DISCONNECTED', 'UNAVAILABLE', /WhatsApp is disconnected/],
  ['OWNER_PAUSED', 'WAHA_OWNER_PAUSED', /The owner paused WhatsApp sending/],
])(
  'shows one %s notice when the session and two delivery rows share the text',
  async (session, delivery, text) => {
    query.mockResolvedValue(
      [session, delivery, delivery].map((outcome) => ({
        outcome,
        receiptNumber: null,
        saleId: null,
        branchId: null,
      }))
    );
    render(await WahaDeliveryNotice());
    expect(screen.getAllByText(text)).toHaveLength(1);
  }
);
