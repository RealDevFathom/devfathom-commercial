// @vitest-environment node
import { Client } from 'pg';
import { expect, it } from 'vitest';

import { buildShiftHandover } from './shift-handover';

const url = process.env.TEST_DATABASE_URL;

it.runIf(url)(
  'keeps the exact cents in a PostgreSQL drawer total and signed variance',
  async () => {
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const { rows } = await client.query<{ expected: string; variance: string }>(`
      WITH drawer AS (
        SELECT SUM(amount) AS expected
        FROM (VALUES (9007199254740900::bigint), (91::bigint)) AS movements(amount)
      )
      SELECT expected, 1 - expected AS variance FROM drawer
    `);
      const note = buildShiftHandover(
        {
          pendingRx: 0,
          openOrders: 0,
          restockPromises: 0,
          countedMinor: 1,
          expectedMinor: Number(rows[0]!.expected),
          varianceMinor: Number(rows[0]!.variance),
        },
        '2026-01-01',
        'PKR',
        []
      );
      expect(note.split('\n')).toContain(
        'Drawer cash: PKR 0.01 counted; PKR 90071992547409.91 expected; signed variance -PKR 90071992547409.90.'
      );
    } finally {
      await client.end();
    }
  }
);
