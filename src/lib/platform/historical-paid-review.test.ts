import { describe, expect, it, vi } from 'vitest';

import { Prisma } from '@/generated/prisma/client';

import { decodePaidReviewCursor, readHistoricalPaidReview } from './historical-paid-review';

type ReviewDb = Parameters<typeof readHistoricalPaidReview>[0];

function client() {
  const mock = {
    platformInvoice: {
      findMany: vi.fn().mockResolvedValue([{ id: 'invoice-1', dueAt: new Date('2026-01-02') }]),
    },
    $queryRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      expect(Prisma.sql(strings, ...values).text).toMatch(/^\s*SELECT\b/i);
      return Promise.resolve([]);
    }),
  };
  return { db: mock as unknown as ReviewDb, mock };
}

describe('Historical Paid invoice review data access', () => {
  it('stops unentitled roles before looking up invoices or payments', async () => {
    const { db, mock } = client();
    await expect(readHistoricalPaidReview(db, 'SUPPORT')).rejects.toMatchObject({ status: 403 });
    expect(mock.platformInvoice.findMany).not.toHaveBeenCalled();
    expect(mock.$queryRaw).not.toHaveBeenCalled();
  });

  it('does not reference the Audit ledger for Commercial readers without Audit access', async () => {
    const { db, mock } = client();
    await expect(readHistoricalPaidReview(db, 'FINANCE')).resolves.toMatchObject({
      auditVisible: false,
    });
    const [strings, ...values] = mock.$queryRaw.mock.calls[0]!;
    expect(Prisma.sql(strings, ...values).text).not.toContain('platform_audit_logs');
    expect(mock.platformInvoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: 'PAID' },
        take: 51,
      })
    );
  });

  it('permits an audit reader to determine status evidence without selecting an actor', async () => {
    const { db, mock } = client();
    await expect(readHistoricalPaidReview(db, 'AUDITOR')).resolves.toMatchObject({
      auditVisible: true,
    });
    const [strings, ...values] = mock.$queryRaw.mock.calls[0]!;
    const sql = Prisma.sql(strings, ...values).text;
    expect(sql).toContain('platform_audit_logs');
    expect(sql).not.toContain('actorPlatformUserId');
  });

  it.each([
    '*',
    'a'.repeat(1537),
    Buffer.from(JSON.stringify(['2026', 'id'])).toString('base64url'),
  ])('rejects invalid batch cursors without forwarding them', (value) =>
    expect(() => decodePaidReviewCursor(value)).toThrow('Invalid Paid invoice review cursor.')
  );
});
