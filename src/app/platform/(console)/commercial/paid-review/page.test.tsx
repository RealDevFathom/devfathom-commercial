// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { Prisma } from '@/generated/prisma/client';

import PaidReviewPage from './page';

const { requireRead, platformDb, readReview } = vi.hoisted(() => ({
  requireRead: vi.fn(),
  platformDb: vi.fn(),
  readReview: vi.fn(),
}));

vi.mock('@/lib/platform/page-access', () => ({ requirePlatformRead: requireRead }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ withPlatformDb: platformDb }));
vi.mock('@/lib/platform/historical-paid-review', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform/historical-paid-review')>()),
  readHistoricalPaidReview: readReview,
}));
vi.mock('next/link', () => ({ default: (props: ComponentProps<'a'>) => <a {...props} /> }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const reviewRow = {
  number: 'INV-SYNTHETIC',
  organization: 'Synthetic pharmacy',
  currency: 'USD',
  total: new Prisma.Decimal('1000.50'),
  sameCurrencySettlement: new Prisma.Decimal('10.25'),
  dueAt: new Date('2026-01-02T00:00:00.000Z'),
};

it('requires existing Commercial read access before opening the platform transaction', async () => {
  requireRead.mockRejectedValue(new Error('guard redirected'));
  await expect(PaidReviewPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
    'guard redirected'
  );
  expect(requireRead).toHaveBeenCalledWith('/platform/commercial');
  expect(platformDb).not.toHaveBeenCalled();
});

it('shows existing billing readers exact recorded figures without controls or audit metadata', async () => {
  requireRead.mockResolvedValue({ role: 'FINANCE' });
  platformDb.mockImplementation((read) => read({}));
  readReview.mockResolvedValue({
    rows: [{ ...reviewRow, auditEvidence: 'unavailable' }],
    examined: 1,
    nextCursor: null,
    auditVisible: false,
  });
  const { container } = render(await PaidReviewPage({ searchParams: Promise.resolve({}) }));
  const row = screen.getByRole('row', { name: /INV-SYNTHETIC/ });
  expect(within(row).getByText(/USD\s+1,000\.50/)).toBeInTheDocument();
  expect(within(row).getByText(/USD\s+10\.25/)).toBeInTheDocument();
  expect(screen.queryByRole('columnheader', { name: 'Audit evidence' })).toBeNull();
  expect(screen.getByText(/cannot establish who approved/)).toBeInTheDocument();
  expect(container.querySelector('form')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('distinguishes an audited status action from an unestablished manual Paid outcome', async () => {
  requireRead.mockResolvedValue({ role: 'AUDITOR' });
  platformDb.mockImplementation((read) => read({}));
  readReview.mockResolvedValue({
    rows: [
      { ...reviewRow, auditEvidence: 'manual-paid-recorded' },
      { ...reviewRow, number: 'INV-UNKNOWN', auditEvidence: 'not-established' },
    ],
    examined: 50,
    nextCursor: 'opaque',
    auditVisible: true,
  });
  render(await PaidReviewPage({ searchParams: Promise.resolve({}) }));
  expect(
    within(screen.getByRole('row', { name: /INV-SYNTHETIC/ })).getByText('Manual Paid recorded')
  ).toBeInTheDocument();
  expect(
    within(screen.getByRole('row', { name: /INV-UNKNOWN/ })).getByText(
      'Manual Paid not established'
    )
  ).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Older Paid invoices' })).toHaveAttribute(
    'href',
    '/platform/commercial/paid-review?before=opaque'
  );
});

it('keeps an empty batch distinct from an unavailable review and does not expose errors', async () => {
  requireRead.mockResolvedValue({ role: 'FINANCE' });
  platformDb.mockResolvedValueOnce({
    rows: [],
    examined: 50,
    nextCursor: 'opaque',
    auditVisible: false,
  });
  render(await PaidReviewPage({ searchParams: Promise.resolve({}) }));
  expect(screen.getByText('No recorded settlement mismatches in this batch.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Older Paid invoices' })).toBeInTheDocument();
  cleanup();
  platformDb.mockRejectedValueOnce(new Error('private query error with row data'));
  render(await PaidReviewPage({ searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Invoice records and receivables were not changed.'
  );
  expect(screen.queryByText(/private query error/)).toBeNull();
});

it('rejects malformed pagination inputs without reading billing rows', async () => {
  requireRead.mockResolvedValue({ role: 'FINANCE' });
  render(
    await PaidReviewPage({ searchParams: Promise.resolve({ before: ['duplicate', 'values'] }) })
  );
  expect(screen.getByRole('alert')).toHaveTextContent('does not identify a valid batch');
  expect(platformDb).not.toHaveBeenCalled();
});
