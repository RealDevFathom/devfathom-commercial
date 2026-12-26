import { describe, expect, it } from 'vitest';

import { financeCsvCell, readTransactionExport } from './finance-csv';

describe('financeCsvCell', () => {
  it.each(['=HYPERLINK("https://example.com")', '+cmd', '-danger', '@SUM(A1:A2)'])(
    'neutralizes formula-leading agency finance text: %s',
    (value) => {
      expect(financeCsvCell(value)).toBe(`"'${value.replaceAll('"', '""')}"`);
    }
  );

  it.each(
    [' ', '\t', '\r', '\n'].flatMap((prefix) =>
      ['=', '+', '-', '@'].map((marker) => `${prefix}${marker}danger`)
    )
  )('neutralizes whitespace-prefixed agency finance formulas: %j', (value) => {
    expect(financeCsvCell(value)).toBe(`"'${value.replace(/[\t\r\n]/g, ' ')}"`);
  });

  it('flattens control characters so they cannot create CSV records', () => {
    expect(financeCsvCell('client\r\n=1+1')).toBe('"client  =1+1"');
  });

  it('quotes ordinary text without changing it', () => {
    expect(financeCsvCell('Client "A"')).toBe('"Client ""A"""');
  });

  it('keeps negative numeric amounts numeric', () => {
    expect(financeCsvCell(-125)).toBe('"-125"');
  });
});

describe('transaction export', () => {
  const transactions = Array.from({ length: 205 }, (_, index) => ({ id: String(index) }));

  it('includes every page beyond the 50 most recent transactions', async () => {
    const result = await readTransactionExport(async (cursor, limit) => {
      const start = cursor == null ? 0 : Number(cursor) + 1;
      return transactions.slice(start, start + limit);
    });
    expect(result).toEqual(transactions);
  });

  it('rejects an incomplete download on failure or a repeated page', async () => {
    await expect(
      readTransactionExport(async (cursor, limit) => {
        if (cursor) throw new Error('Interrupted');
        return transactions.slice(0, limit);
      })
    ).rejects.toThrow('Interrupted');
    await expect(
      readTransactionExport(async (_, limit) => transactions.slice(0, limit))
    ).rejects.toThrow(/ledger changed/);
  });
});
