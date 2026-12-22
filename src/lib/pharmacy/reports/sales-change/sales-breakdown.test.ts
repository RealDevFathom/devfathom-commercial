import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { readSalesChange } from './sales-breakdown';

const current = {
  filters: { from: '2024-03-01', to: '2024-03-02', branchIds: ['east', 'west'] },
  metrics: { salesMinor: 150, refundsMinor: 15 },
};
const previous = {
  filters: { from: '2024-02-28', to: '2024-02-29', branchIds: ['west', 'east'] },
  metrics: { salesMinor: 100, refundsMinor: 5 },
};

function fixture(now: number, before: number) {
  const count = vi.fn().mockResolvedValueOnce(now).mockResolvedValueOnce(before);
  const db = { pharmacySale: { count } } as unknown as Prisma.TransactionClient;
  return { db, count };
}

describe('live sales change', () => {
  it('uses the exact previous ticket for the invoice effect, even when both displayed averages match', async () => {
    const { db } = fixture(6, 3);
    const result = await readSalesChange(
      db,
      'org',
      {
        ...current,
        metrics: { salesMinor: 200, refundsMinor: 15 },
      },
      previous
    );
    expect(result?.current.averageTicketMinor).toBe(33);
    expect(result?.previous?.averageTicketMinor).toBe(33);
    expect(result?.change).toEqual({
      invoiceCount: 3,
      salesMinor: 100,
      refundEffectMinor: -10,
      netSalesMinor: 90,
      effects: { invoiceCountMinor: 100, averageTicketMinor: 0 },
    });
  });

  it('counts only completed invoices in the same branches on two disjoint business-date ranges', async () => {
    const { db, count } = fixture(3, 1);
    const result = await readSalesChange(db, 'org', current, previous);
    expect(count.mock.calls).toEqual([
      [
        {
          where: {
            organizationId: 'org',
            branchId: { in: ['east', 'west'] },
            status: 'COMPLETED',
            businessDate: { gte: new Date('2024-03-01'), lt: new Date('2024-03-03') },
          },
        },
      ],
      [
        {
          where: {
            organizationId: 'org',
            branchId: { in: ['west', 'east'] },
            status: 'COMPLETED',
            businessDate: { gte: new Date('2024-02-28'), lt: new Date('2024-03-01') },
          },
        },
      ],
    ]);
    expect(result?.current).toEqual({
      period: { from: '2024-03-01', to: '2024-03-02' },
      invoiceCount: 3,
      salesMinor: 150,
      refundsMinor: 15,
      netSalesMinor: 135,
      averageTicketMinor: 50,
    });
    expect(result?.previous?.invoiceCount).toBe(1);
    expect(result?.change).toEqual({
      invoiceCount: 2,
      salesMinor: 50,
      refundEffectMinor: -10,
      netSalesMinor: 40,
      effects: { invoiceCountMinor: 200, averageTicketMinor: -150 },
    });
  });

  it('explains a decline with fewer bills even when the ticket rises and refunds fall', async () => {
    const { db } = fixture(1, 3);
    const result = await readSalesChange(
      db,
      'org',
      { ...current, metrics: { salesMinor: 75, refundsMinor: 0 } },
      previous
    );
    expect(result?.change).toEqual({
      invoiceCount: -2,
      salesMinor: -25,
      refundEffectMinor: 5,
      netSalesMinor: -20,
      effects: { invoiceCountMinor: -67, averageTicketMinor: 42 },
    });
  });

  it('distinguishes a real zero ticket from a refund-only day without invoices', async () => {
    const { db } = fixture(0, 1);
    const result = await readSalesChange(
      db,
      'org',
      { ...current, metrics: { salesMinor: 0, refundsMinor: 15 } },
      { ...previous, metrics: { salesMinor: 0, refundsMinor: 0 } }
    );
    expect(result?.current).toMatchObject({
      invoiceCount: 0,
      averageTicketMinor: null,
      netSalesMinor: -15,
    });
    expect(result?.previous).toMatchObject({
      invoiceCount: 1,
      averageTicketMinor: 0,
      netSalesMinor: 0,
    });
    expect(result?.change).toMatchObject({
      netSalesMinor: -15,
      refundEffectMinor: -15,
      effects: null,
    });
  });

  it('retains the change from an empty period without inventing a prior ticket', async () => {
    const { db } = fixture(1, 0);
    const result = await readSalesChange(db, 'org', current, {
      ...previous,
      metrics: { salesMinor: 0, refundsMinor: 0 },
    });
    expect(result?.previous).toMatchObject({
      invoiceCount: 0,
      averageTicketMinor: null,
      netSalesMinor: 0,
    });
    expect(result?.change).toMatchObject({ invoiceCount: 1, netSalesMinor: 135, effects: null });
  });

  it.each([
    null,
    { ...previous, filters: { ...previous.filters, from: '2024-02-29' } },
    { ...previous, filters: { ...previous.filters, to: '2024-03-01' } },
    { ...previous, filters: { ...previous.filters, branchIds: ['east', 'south'] } },
    { ...previous, filters: { ...previous.filters, branchIds: ['east'] } },
    { ...previous, filters: { ...previous.filters, batchId: 'lot' } },
    { ...previous, metrics: { salesMinor: null, refundsMinor: 0 } },
    { ...previous, metrics: { salesMinor: 0, refundsMinor: null } },
  ])(
    'keeps current figures alone when the prior is unavailable or incompatible (%#)',
    async (prior) => {
      const { db, count } = fixture(2, 1);
      const result = await readSalesChange(db, 'org', current, prior);
      expect(count).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        current: { netSalesMinor: 135 },
        previous: null,
        change: null,
      });
    }
  );

  it.each([null, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects missing or invalid sales %s before counting',
    async (salesMinor) => {
      const { db, count } = fixture(1, 1);
      expect(
        await readSalesChange(
          db,
          'org',
          { ...current, metrics: { salesMinor, refundsMinor: 0 } },
          previous
        )
      ).toBeNull();
      expect(count).not.toHaveBeenCalled();
    }
  );

  it('refuses to combine positive sales with no completed invoices', async () => {
    const { db } = fixture(0, 1);
    expect(await readSalesChange(db, 'org', current, previous)).toBeNull();
  });

  it('keeps exact integer contributions even when the multiplication exceeds safe number precision', async () => {
    const { db } = fixture(4, 3);
    const result = await readSalesChange(db, 'org', current, {
      ...previous,
      metrics: { salesMinor: 6000000000000002, refundsMinor: 0 },
    });
    expect(result?.change?.effects).toEqual({
      invoiceCountMinor: 2000000000000001,
      averageTicketMinor: -7999999999999853,
    });
  });

  it('withholds an unrepresentable split but preserves a safe net change', async () => {
    const { db } = fixture(3, 1);
    const result = await readSalesChange(db, 'org', current, {
      ...previous,
      metrics: { salesMinor: Number.MAX_SAFE_INTEGER, refundsMinor: 0 },
    });
    expect(result?.change).toMatchObject({
      netSalesMinor: 135 - Number.MAX_SAFE_INTEGER,
      effects: null,
    });
  });

  it('withholds a net change outside the safe integer range', async () => {
    const { db } = fixture(0, 1);
    const result = await readSalesChange(
      db,
      'org',
      { ...current, metrics: { salesMinor: 0, refundsMinor: Number.MAX_SAFE_INTEGER } },
      previous
    );
    expect(result?.change).toBeNull();
  });
});
