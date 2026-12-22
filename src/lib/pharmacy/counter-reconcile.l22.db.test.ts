import { Client } from 'pg';
import { describe, expect, it } from 'vitest';

import { reconcileSalesCsv } from './counter-reconcile';

describe.runIf(process.env.TEST_DATABASE_URL)('counter reconciliation CSV', () => {
  it('matches PostgreSQL exact-decimal totals at the safe integer boundary', async () => {
    const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      const { rows } = await client.query<{ paisa: string; rupees: string }>(`
        SELECT paisa::text, (paisa * 0.01)::text AS rupees
        FROM generate_series(9007199254740890::bigint, 9007199254740991::bigint) AS amounts(paisa)
      `);
      for (const { paisa, rupees } of rows) {
        const amount = Number(paisa);
        const csv = reconcileSalesCsv([
          {
            recordKey: 'test-record',
            counterName: null,
            deviceId: 'test-counter',
            commandId: 'test-sale',
            sequence: 1,
            receiptNumber: null,
            soldAt: '2026-12-01T00:00:00Z',
            amountMinor: amount,
            cashReceivedMinor: amount,
            cashierName: null,
            sealHash: null,
            lines: [
              {
                medicineName: null,
                medicineId: 'test-item',
                saleUnit: 'UNIT',
                quantity: 1,
                lineTotalMinor: amount,
              },
            ],
          },
        ]);
        const cells = csv.split('\n')[1]!.split(',');
        expect([cells[4], cells[5], cells[9]]).toEqual([rupees, rupees, rupees]);
      }
    } finally {
      await client.end();
    }
  });
});
