import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ context: vi.fn(), overview: vi.fn() }));

vi.mock('next/navigation', () => ({
  unstable_rethrow: (error: unknown) => {
    throw error;
  },
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/pharmacy/loyalty/prepaid',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('../prepaid-router', () => ({
  pharmacyPrepaidRouter: { createCaller: () => ({ overview: mocks.overview }) },
}));
vi.mock('./forms', () => ({
  TierSettingsForm: () => <div>Tier form</div>,
  PrepaidPaymentForm: () => <div>Payment form</div>,
  PrepaidPinForm: () => <div>PIN form</div>,
}));

import PrepaidPage from './page';

// 00:30 in Karachi on 1 Nov is 19:30 UTC on 31 Oct.
const boundary = new Date('2026-10-31T19:30:00Z');
const tiers = [{ name: 'Silver', upfrontMinor: 500000, discountBasisPoints: 500 }];

function overview() {
  return {
    liabilityMinor: 0,
    branches: [],
    drawers: [],
    customers: [{ id: 'c1', displayName: 'Retail customer', prepaidAccount: null }],
    versions: [
      { id: 'v2', version: 2, effectiveFrom: boundary, refundable: true, tiers },
      { id: 'v1', version: 1, effectiveFrom: boundary, refundable: false, tiers },
    ],
    entries: [
      {
        id: 'e1',
        sequence: 1,
        kind: 'PAYMENT',
        createdAt: boundary,
        amountMinor: 500000,
        balanceAfterMinor: 500000,
        tierBefore: null,
        tierAfter: 'Silver',
        refundable: true,
      },
      {
        id: 'e2',
        sequence: 2,
        kind: 'SPEND',
        createdAt: boundary,
        amountMinor: -10000,
        balanceAfterMinor: 490000,
        tierBefore: 'Silver',
        tierAfter: 'Silver',
        refundable: null,
      },
    ],
  };
}

async function show(timezone: string | null) {
  mocks.context.mockResolvedValue({ organization: { timezone } });
  mocks.overview.mockResolvedValue(overview());
  render(await PrepaidPage({ searchParams: Promise.resolve({ customerId: 'c1' }) }));
}

describe('prepaid tiers page wording', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('shows times on the organisation clock with plain entry labels', async () => {
    await show('Asia/Karachi');
    const text = document.body.textContent ?? '';
    expect(text).toContain('1 Nov 2026, 12:30 AM PKT');
    expect(text).not.toMatch(/\bUTC\b/);
    expect(text).toContain('Upfront payment');
    expect(text).toContain('Spent at the counter');
    expect(text).not.toMatch(/\b(PAYMENT|SPEND|REFUND)\b/);
  });

  it('uses Asia/Karachi when the organisation has no time zone', async () => {
    await show(null);
    expect(document.body.textContent).toContain('1 Nov 2026, 12:30 AM PKT');
    expect(screen.queryByText(/UTC/)).toBeNull();
  });

  it('shows a human entry number, never the internal entry id', async () => {
    await show('Asia/Karachi');
    const text = document.body.textContent ?? '';
    expect(text).toContain('Entry no. 1');
    expect(text).toContain('Entry no. 2');
    expect(text).not.toMatch(/Reference:/);
    expect(text).not.toMatch(/\be[12]\b/);
  });
});
