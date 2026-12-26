import { describe, expect, it } from 'vitest';
import { calculateFolioBalance, folioDates } from './folios';

describe('hotel folio ledger', () => {
  it('nets charges, reversals, collections and refunds in minor units', () => {
    expect(
      calculateFolioBalance(
        'USD',
        [
          { grossMinor: BigInt(12_000), currency: 'USD', reversesEntryId: null },
          { grossMinor: BigInt(3_000), currency: 'USD', reversesEntryId: null },
          { grossMinor: BigInt(3_000), currency: 'USD', reversesEntryId: 'entry-2' },
        ],
        [
          { amountMinor: BigInt(12_000), currency: 'USD', direction: 'COLLECTION' },
          { amountMinor: BigInt(2_000), currency: 'USD', direction: 'REFUND' },
        ]
      )
    ).toBe(BigInt(2_000));
  });

  it('shows a fully paid folio as zero, not the charged amount', () => {
    expect(
      calculateFolioBalance(
        'PKR',
        [{ grossMinor: BigInt(5_000), currency: 'PKR', reversesEntryId: null }],
        [{ amountMinor: BigInt(5_000), currency: 'PKR', direction: 'COLLECTION' }]
      )
    ).toBe(BigInt(0));
  });

  it('rejects mixed currencies', () => {
    expect(() =>
      calculateFolioBalance(
        'USD',
        [{ grossMinor: BigInt(1), currency: 'EUR', reversesEntryId: null }],
        []
      )
    ).toThrow('currency');
  });
});

describe('folio dates', () => {
  const closed = {
    status: 'CLOSED' as const,
    updatedAt: new Date('2028-03-05T02:00:00Z'),
    reservation: {
      checkedInAt: new Date('2028-02-28T21:00:00Z'),
      checkedOutAt: new Date('2028-02-29T20:00:00Z'),
    },
  };
  it('uses the property calendar at checkout and ignores later activity', () => {
    expect(folioDates(closed, 'Asia/Karachi')).toEqual({
      timezone: 'Asia/Karachi',
      checkInDate: '2028-02-29',
      checkOutDate: '2028-03-01',
      invoiceDate: '2028-03-01',
    });
    expect(folioDates(closed, 'America/Chicago').invoiceDate).toBe('2028-02-29');
  });
  it('uses the closure date without inventing a stay for legacy or cancelled folios', () => {
    const reservation = { checkedInAt: null, checkedOutAt: null };
    expect(folioDates({ ...closed, reservation }, 'America/Chicago')).toMatchObject({
      checkInDate: null,
      checkOutDate: null,
      invoiceDate: '2028-03-04',
    });
    expect(
      folioDates({ ...closed, status: 'OPEN', reservation }, 'America/Chicago').invoiceDate
    ).toBeNull();
  });
});
