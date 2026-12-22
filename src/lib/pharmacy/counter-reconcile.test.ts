import { describe, expect, it, vi } from 'vitest';
import { createMemoryDriver } from '@/lib/retail-terminal/local-store';
import { MAX_QUEUED_COUNTER_COMMANDS, type CounterQueuedCommand } from './counter-command-queue';
import {
  COUNTER_RECONCILE_INDEX_KEY,
  keepUnsentSales,
  readReconcileIndex,
  readReconcileRecord,
  reconcileRecordKey,
  reconcileSalesCsv,
  reconcileSalesOf,
  settleReconciledSale,
  type ReconcileSale,
} from './counter-reconcile';

const scope = { organizationId: 'test-org', branchId: 'test-branch', deviceId: 'test-device' };
const key = reconcileRecordKey(scope);
const retiredAt = '2026-06-03T03:15:00.000Z';
const retirement = {
  scope,
  retiredAt,
  counterName: 'Test Counter',
  reason: 'REVOKED' as const,
  snapshotArchive: [],
};
const catalog = {
  payloadHash: 'test-catalog-hash',
  payload: [{ id: 'test-item', productName: '  Synthetic Item  ' }],
};
const rules = { payloadHash: 'test-rules-hash', payload: { operator: { name: 'Test Cashier' } } };

function sale(sequence: number, payload: Record<string, unknown> = {}): CounterQueuedCommand {
  return {
    commandId: `test-command-${sequence}`,
    idempotencyKey: `test-command-${sequence}`,
    sequence,
    action: 'CASH_OTC_SALE',
    payload,
    clientOriginAt: '2026-06-02T23:15:00.000Z',
    receiptNumber: 100 + sequence,
    status: 'PENDING',
    attempts: 0,
    serverRef: null,
    rejection: null,
    sealHash: `test-seal-${sequence}`,
  };
}

const csvSale: ReconcileSale = {
  recordKey: key,
  counterName: null,
  deviceId: scope.deviceId,
  commandId: 'test-command',
  sequence: 1,
  receiptNumber: null,
  soldAt: sale(1).clientOriginAt,
  amountMinor: 101,
  cashReceivedMinor: null,
  cashierName: null,
  sealHash: null,
  lines: [],
};

async function readRequired(driver: ReturnType<typeof createMemoryDriver>) {
  const record = await readReconcileRecord(driver, key);
  expect(record).not.toBeNull();
  return record!;
}

describe('reconcile storage', () => {
  it('partitions record keys by business, branch and device and refuses empty scope IDs', () => {
    expect(key).toBe('test-org::test-branch::test-device::reconcile');
    for (const field of ['organizationId', 'branchId', 'deviceId'] as const) {
      expect(reconcileRecordKey({ ...scope, [field]: 'test-other' })).not.toBe(key);
      expect(() => reconcileRecordKey({ ...scope, [field]: ' ' })).toThrow('non-empty id');
    }
  });

  it('returns an empty index for missing or non-array rows and keeps only well-formed entries', async () => {
    const driver = createMemoryDriver();
    expect(await readReconcileIndex(driver)).toEqual([]);
    await driver.write(COUNTER_RECONCILE_INDEX_KEY, { entries: {} });
    expect(await readReconcileIndex(driver)).toEqual([]);
    const entry = { ...scope, recordKey: key, retiredAt, counterName: null };
    await driver.write(COUNTER_RECONCILE_INDEX_KEY, {
      entries: [null, {}, { ...entry, counterName: 1 }, entry],
    });
    expect(await readReconcileIndex(driver)).toEqual([entry]);
  });

  it('refuses missing, malformed, wrong-business, wrong-branch and wrong-device records', async () => {
    const driver = createMemoryDriver();
    expect(await readReconcileRecord(driver, key)).toBeNull();
    expect(await settleReconciledSale(driver, key, 'missing')).toBeNull();
    await keepUnsentSales(driver, { ...retirement, sales: [sale(1)] });
    const record = await readRequired(driver);
    for (const malformed of [
      null,
      1,
      { ...record, kind: 'legacy' },
      { ...record, version: 0 },
      { ...record, scope: null },
      { ...record, sales: null },
      { ...record, snapshotArchive: null },
      ...(['organizationId', 'branchId', 'deviceId'] as const).map((field) => ({
        ...record,
        scope: { ...scope, [field]: 'test-other' },
      })),
    ]) {
      await driver.write(key, malformed);
      expect(await readReconcileRecord(driver, key)).toBeNull();
    }
  });

  it('preserves the first retirement and sealed sale, merges new sales by sequence, and deduplicates archive payloads', async () => {
    const driver = createMemoryDriver();
    const first = sale(1, { seal: { lineTotalsMinor: [101] } });
    const third = { ...sale(3), clientOriginAt: '2026-06-02T22:15:00.000Z' };
    await keepUnsentSales(driver, {
      ...retirement,
      sales: [third, first],
      snapshotArchive: [catalog],
    });
    await keepUnsentSales(driver, {
      ...retirement,
      counterName: 'Renamed test counter',
      reason: 'REMOVED',
      retiredAt: '2026-06-04T00:00:00.000Z',
      sales: [sale(2), sale(1)],
      snapshotArchive: [{ ...catalog, payload: [] }, rules, rules],
    });
    expect(await readRequired(driver)).toMatchObject({
      scope,
      counterName: retirement.counterName,
      retiredAt,
      reason: 'REVOKED',
      sales: [first, sale(2), third],
      snapshotArchive: [catalog, rules],
    });
    expect(await readReconcileIndex(driver)).toEqual([
      { ...scope, recordKey: key, counterName: retirement.counterName, retiredAt },
    ]);
  });

  it('retains every sale from a full offline queue', async () => {
    const driver = createMemoryDriver();
    const sales = Array.from({ length: MAX_QUEUED_COUNTER_COMMANDS }, (_, i) => sale(i + 1));
    await keepUnsentSales(driver, { ...retirement, sales: sales.toReversed() });
    expect((await readRequired(driver)).sales).toEqual(sales);
  });

  it('writes the record before the index and retains the sale when the index write fails', async () => {
    const driver = createMemoryDriver();
    const write = driver.write.bind(driver);
    const failure = new Error('Synthetic storage quota failure');
    vi.spyOn(driver, 'write').mockImplementation(async (address, document) => {
      if (address === COUNTER_RECONCILE_INDEX_KEY) throw failure;
      await write(address, document);
    });
    await expect(keepUnsentSales(driver, { ...retirement, sales: [sale(1)] })).rejects.toBe(
      failure
    );
    expect((await readRequired(driver)).sales).toEqual([sale(1)]);
    expect(await readReconcileIndex(driver)).toEqual([]);
  });

  it('does not rewrite an unknown sale, prunes only unused snapshots, and removes the last record without removing another branch', async () => {
    const driver = createMemoryDriver();
    const first = sale(1, {
      snapshots: [{ envelope: { kind: 'CATALOG', payloadHash: catalog.payloadHash } }],
    });
    const second = sale(2, {
      snapshots: [{ envelope: { kind: 'RULES', payloadHash: rules.payloadHash } }],
    });
    const other = { ...scope, branchId: 'other-test-branch' };
    await keepUnsentSales(driver, {
      ...retirement,
      sales: [first, second],
      snapshotArchive: [catalog, rules],
    });
    await keepUnsentSales(driver, { ...retirement, scope: other, sales: [sale(1)] });
    const write = vi.spyOn(driver, 'write');
    const remove = vi.spyOn(driver, 'remove');
    expect(await settleReconciledSale(driver, key, '')).toEqual(await readRequired(driver));
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(await settleReconciledSale(driver, key, first.commandId)).toMatchObject({
      sales: [second],
      snapshotArchive: [rules],
    });
    expect((await readRequired(driver)).sales).toEqual([second]);
    expect(await settleReconciledSale(driver, key, second.commandId)).toBeNull();
    expect(await readReconcileRecord(driver, key)).toBeNull();
    expect(await readReconcileIndex(driver)).toMatchObject([
      { ...other, recordKey: reconcileRecordKey(other) },
    ]);
  });
});

describe('reconcile display and CSV', () => {
  it('resolves inline and archived snapshots and uses the sale instant and sealed line totals', async () => {
    const driver = createMemoryDriver();
    const command = sale(1, {
      snapshots: [
        { envelope: { kind: 'CATALOG', payloadHash: catalog.payloadHash } },
        {
          envelope: { kind: 'RULES', payloadHash: rules.payloadHash },
          payload: { operator: { name: 'Inline Cashier' } },
        },
      ],
      lines: [
        { medicineId: 'test-item', saleUnit: 'UNIT', quantity: 2 },
        { medicineId: 'unlisted-test-item', saleUnit: 'UNIT', quantity: 0 },
      ],
      seal: { lineTotalsMinor: [101] },
      amountMinor: 101,
      cashReceivedMinor: 200,
    });
    await keepUnsentSales(driver, {
      ...retirement,
      sales: [command, { ...sale(2), sealHash: undefined, receiptNumber: null }],
      snapshotArchive: [catalog, rules],
    });
    const rows = reconcileSalesOf(await readRequired(driver), key);
    expect(rows).toEqual([
      {
        ...csvSale,
        counterName: retirement.counterName,
        commandId: command.commandId,
        sequence: 1,
        receiptNumber: 101,
        cashReceivedMinor: 200,
        cashierName: 'Inline Cashier',
        sealHash: command.sealHash,
        lines: [
          {
            medicineName: 'Synthetic Item',
            medicineId: 'test-item',
            saleUnit: 'UNIT',
            quantity: 2,
            lineTotalMinor: 101,
          },
          {
            medicineName: null,
            medicineId: 'unlisted-test-item',
            saleUnit: 'UNIT',
            quantity: 0,
            lineTotalMinor: null,
          },
        ],
      },
      {
        ...csvSale,
        counterName: retirement.counterName,
        commandId: 'test-command-2',
        sequence: 2,
        amountMinor: 0,
      },
    ]);
  });

  it('exports a header for no sales, an empty-line sale, and one correctly escaped row per item', () => {
    expect(reconcileSalesCsv([]).trimEnd().split('\n')).toEqual([
      'Counter,Receipt number,Sold at,Cashier,Bill total (Rs),Cash received (Rs),Medicine,Unit,Quantity,Line total (Rs),Sequence,Seal',
    ]);
    expect(reconcileSalesCsv([csvSale]).split('\n')[1]).toBe(
      'test-device,,2026-06-02T23:15:00.000Z,,1.01,,,,,,1,'
    );
    expect(
      reconcileSalesCsv([
        {
          ...csvSale,
          counterName: 'Test "A", main',
          cashReceivedMinor: 0,
          lines: [
            {
              medicineName: 'Item\nlabel',
              medicineId: 'test-x',
              saleUnit: 'UNIT',
              quantity: 1,
              lineTotalMinor: 100,
            },
            {
              medicineName: null,
              medicineId: 'test-y',
              saleUnit: 'STRIP',
              quantity: 0,
              lineTotalMinor: -1,
            },
          ],
        },
      ])
    ).toContain(
      '"Test ""A"", main",,2026-06-02T23:15:00.000Z,,1.01,0.00,"Item\nlabel",UNIT,1,1.00,1,\n"Test ""A"", main",,2026-06-02T23:15:00.000Z,,1.01,0.00,test-y,STRIP,0,\'-0.01,1,\n'
    );
  });

  it('exports the maximum safe minor-unit integer', () => {
    expect(reconcileSalesCsv([{ ...csvSale, amountMinor: Number.MAX_SAFE_INTEGER }])).toContain(
      ',90071992547409.91,'
    );
  });

  it('exports an adjacent safe integer without changing its paisa', () => {
    expect(reconcileSalesCsv([{ ...csvSale, amountMinor: Number.MAX_SAFE_INTEGER - 1 }])).toContain(
      ',90071992547409.90,'
    );
  });

  it.each([Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, 1.5, NaN, Infinity])(
    'refuses to export %s paisa',
    (amountMinor) => {
      expect(() => reconcileSalesCsv([{ ...csvSale, amountMinor }])).toThrow(/safe integer/i);
    }
  );
});
