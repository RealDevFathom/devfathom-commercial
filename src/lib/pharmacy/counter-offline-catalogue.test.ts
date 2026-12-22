import { describe, expect, it, vi } from 'vitest';
import { createMemoryDriver } from '@/lib/retail-terminal/local-store';
import {
  counterOfflineReadiness,
  offlineCatalogueRows,
  offlinePriceCheckRows,
  offlineSaleRows,
  searchOfflineCatalogue,
} from './counter-offline-catalogue';
import {
  PharmacyCounterRuntime,
  type CounterRuntimeState,
  type StoredCounterSnapshot,
} from './counter-offline-runtime';
import { MIS_SIZED_LOT_REASON } from './counter-pricing';

const scope = {
  organizationId: 'synthetic-org',
  branchId: 'synthetic-branch',
  deviceId: 'synthetic-counter',
};
const issuedAt = '2030-01-01T00:00:00.000Z';
const expiresAt = '2030-01-03T00:00:00.000Z';
const lotExpiry = '2030-02-01T00:00:00.000Z';
const now = Date.parse(issuedAt);
const safetyLease = {
  issuedAt,
  expiresAt,
  recallVersion: 1,
  licenceVersion: 1,
  ruleVersion: 1,
  recalledBatchIds: [],
};
const packLevels = [
  { id: 'box', level: 'BOX', parentPackLevelId: null, unitsPerParent: 1 },
  { id: 'strip', level: 'STRIP', parentPackLevelId: 'box', unitsPerParent: 2 },
  { id: 'unit', level: 'UNIT', parentPackLevelId: 'strip', unitsPerParent: 5 },
];
const presentation = {
  id: 'presentation-a',
  presentation: 'Sample tablets',
  dosageForm: 'TABLET',
  packLevels,
};
const medicine = { id: 'medicine-a', productName: 'Sample Alpha', presentations: [presentation] };
const lot = {
  id: 'lot-a',
  packLevelId: 'box',
  unitsPerPack: 10,
  printedMrpMinor: 103,
  receivedExpiresAt: lotExpiry,
  roundingIncrementMinor: 5,
  batchNumber: 'SAMPLE-A',
};
const quota = {
  inventoryLotId: lot.id,
  stockLocationId: 'shelf-a',
  quotaUnits: 30,
  consumedUnits: 10,
};
const lease = { leaseId: 'lease-a', blockStart: 1, blockEnd: 1000, nextNumber: 1000 };

function snapshot(
  kind: StoredCounterSnapshot['envelope']['kind'],
  payload: unknown = []
): StoredCounterSnapshot {
  return {
    verified: true,
    signature: 'synthetic-signature',
    payload,
    envelope: {
      ...scope,
      kind,
      issuedAt,
      expiresAt,
      safetyLease,
      version: 1,
      signingKeyId: 'test-key',
      payloadHash: '0'.repeat(64),
    },
  };
}

// This helper consumes the runtime's already verified, scope-checked state.
// No signed snapshot is installed and no storage or network is used here.
function state({
  catalog = [medicine] as unknown,
  prices = [lot] as unknown,
  quotas = [quota],
}: { catalog?: unknown; prices?: unknown; quotas?: (typeof quota)[] } = {}): CounterRuntimeState {
  return {
    scope,
    schemaVersion: 1,
    catalog: {
      snapshotPublicKey: 'test-key',
      snapshots: [
        snapshot('CATALOG', catalog),
        snapshot('PRICES', prices),
        snapshot('TAX'),
        snapshot('RULES'),
        snapshot('LOT_BALANCES'),
      ],
    },
    queue: {
      deviceId: scope.deviceId,
      nextSequence: 1,
      replay: 'READY',
      commands: [],
      leases: [lease],
      quotas,
      safetyLeaseEvents: [],
    },
  };
}

const baseRow = {
  inventoryLotId: lot.id,
  stockLocationId: quota.stockLocationId,
  medicineId: medicine.id,
  medicineName: medicine.productName,
  presentation: presentation.presentation,
  unitsPerPack: 10,
  packPriceMinor: 103,
  unitsLeft: 20,
  expiresAt: lotExpiry,
};

describe('offline counter catalogue rows', () => {
  it('projects only the catalogue fields and keeps the exact printed MRP and unused quota', () => {
    expect(offlineCatalogueRows(state(), now)).toEqual([baseRow]);
    expect(offlineSaleRows(state(), now)).toEqual([
      {
        ...baseRow,
        presentationId: presentation.id,
        packLevelId: lot.packLevelId,
        dosageForm: 'TABLET',
        roundingIncrementMinor: 5,
        batchNumber: 'SAMPLE-A',
        saleUnits: [
          { kind: 'PACK', packLevelId: 'box', levelLabel: 'BOX', canonicalUnitsPerSaleUnit: 10 },
          {
            kind: 'STRIP',
            packLevelId: 'strip',
            levelLabel: 'STRIP',
            canonicalUnitsPerSaleUnit: 5,
          },
          { kind: 'UNIT', packLevelId: 'unit', levelLabel: 'UNIT', canonicalUnitsPerSaleUnit: 1 },
        ],
      },
    ]);
  });

  it('uses the recorded lot conversion when the catalogue conversion disagrees', () => {
    expect(
      offlineSaleRows(state({ prices: [{ ...lot, unitsPerPack: 7 }] }), now)[0]?.saleUnits
    ).toEqual([
      // T3e: the setup sizes the box at 10, so a lot frozen at 7 is mis-sized and sells
      // only as its own sealed box of 7; the loose unit is listed but refused.
      { kind: 'PACK', packLevelId: 'box', levelLabel: 'BOX', canonicalUnitsPerSaleUnit: 7 },
      {
        kind: 'UNIT',
        packLevelId: 'box',
        levelLabel: 'UNIT',
        canonicalUnitsPerSaleUnit: 1,
        notSellableReason: MIS_SIZED_LOT_REASON,
        notSellableCode: 'MIS_SIZED_LOT',
      },
    ]);
  });

  it('falls back to a generic single-unit sealed pack for a legacy catalogue and keeps unknown fields null', () => {
    const catalog = [
      {
        ...medicine,
        presentations: [
          {
            id: presentation.id,
            presentation: presentation.presentation,
            packLevels: [{ id: 'box' }],
          },
        ],
      },
    ];
    const prices = [
      { ...lot, unitsPerPack: 1, roundingIncrementMinor: undefined, batchNumber: '' },
    ];
    expect(offlineSaleRows(state({ catalog, prices }), now)[0]).toMatchObject({
      roundingIncrementMinor: null,
      batchNumber: null,
      dosageForm: null,
      saleUnits: [
        { kind: 'PACK', packLevelId: 'box', levelLabel: 'PACK', canonicalUnitsPerSaleUnit: 1 },
      ],
    });
  });

  it('lists price-check lots once without giving them sale quota or a location', () => {
    const otherPrice = { ...lot, id: 'lot-b' };
    const prepared = state({
      prices: [lot, otherPrice],
      quotas: [quota, { ...quota, stockLocationId: 'shelf-b' }],
    });
    expect(
      offlineSaleRows(prepared, now).map((row) => [
        row.inventoryLotId,
        row.stockLocationId,
        row.unitsLeft,
      ])
    ).toEqual([
      ['lot-a', 'shelf-a', 20],
      ['lot-a', 'shelf-b', 20],
    ]);
    for (const queue of [prepared.queue, null]) {
      expect(
        offlinePriceCheckRows({ ...prepared, queue }, now).map((row) => [
          row.inventoryLotId,
          row.stockLocationId,
          row.unitsLeft,
        ])
      ).toEqual([
        ['lot-a', '', 0],
        ['lot-b', '', 0],
      ]);
    }
    expect(offlineSaleRows({ ...prepared, queue: null }, now)).toEqual([]);
  });

  it('sorts by medicine name, expiry, then lot ID', () => {
    const catalog = [
      medicine,
      {
        ...medicine,
        id: 'medicine-b',
        productName: 'Sample Beta',
        presentations: [{ ...presentation, packLevels: [{ id: 'beta-box' }] }],
      },
    ];
    const prices = [
      { ...lot, id: 'lot-beta', packLevelId: 'beta-box' },
      { ...lot, id: 'lot-later', receivedExpiresAt: '2030-03-01T00:00:00.000Z' },
      { ...lot, id: 'lot-b' },
      lot,
    ];
    const quotas = prices.map(({ id }) => ({ ...quota, inventoryLotId: id }));
    expect(
      offlineSaleRows(state({ catalog, prices, quotas }), now).map((row) => row.inventoryLotId)
    ).toEqual(['lot-a', 'lot-b', 'lot-later', 'lot-beta']);
  });

  it.each(['CATALOG', 'PRICES'] as const)(
    'requires an installed, verified %s in its time window',
    (kind) => {
      const prepared = state();
      const snapshots = prepared.catalog!.snapshots;
      const stored = snapshots.find((entry) => entry.envelope.kind === kind)!;
      const other = snapshots.filter((entry) => entry !== stored);
      for (const unusable of [
        [],
        [{ ...stored, verified: false }],
        [
          {
            ...stored,
            envelope: { ...stored.envelope, issuedAt: new Date(now + 1).toISOString() },
          },
        ],
        [{ ...stored, envelope: { ...stored.envelope, expiresAt: issuedAt } }],
        [{ ...stored, envelope: { ...stored.envelope, expiresAt: 'not-a-date' } }],
      ]) {
        const current = {
          ...prepared,
          catalog: { ...prepared.catalog!, snapshots: [...other, ...unusable] },
        };
        expect(offlineSaleRows(current, now)).toEqual([]);
        expect(offlinePriceCheckRows(current, now)).toEqual([]);
      }
      expect(offlineSaleRows(prepared, now)).toHaveLength(1);
      expect(offlineSaleRows(prepared, Date.parse(expiresAt) - 1)).toHaveLength(1);
      expect(offlineSaleRows(prepared, Date.parse(expiresAt))).toEqual([]);
    }
  );

  it.each(['branchId', 'organizationId', 'deviceId'] as const)(
    'never sees a snapshot the runtime refuses for another %s',
    async (field) => {
      const verify = vi.fn(async () => true);
      const runtime = new PharmacyCounterRuntime(
        scope,
        createMemoryDriver(),
        { verify },
        'test-key'
      );
      try {
        const { envelope, payload, signature } = snapshot('CATALOG', [medicine]);
        await expect(
          runtime.installSnapshot({
            envelope: { ...envelope, [field]: 'different-synthetic-id' },
            payload,
            signature,
            payloadHash: envelope.payloadHash,
            nowMs: now,
          })
        ).resolves.toMatchObject({ ok: false, reason: 'SCOPE_MISMATCH' });
        expect(verify).not.toHaveBeenCalled();
        expect(runtime.snapshot().catalog?.snapshots ?? []).toEqual([]);
        expect(offlineCatalogueRows(runtime.snapshot(), now)).toEqual([]);
      } finally {
        runtime.close();
      }
    }
  );

  it('excludes recalls from both installed snapshot leases and the local recall log', () => {
    const prepared = state();
    const rules = prepared.catalog!.snapshots.find((entry) => entry.envelope.kind === 'RULES')!;
    rules.envelope.safetyLease = { ...safetyLease, recalledBatchIds: [lot.id] };
    expect(offlineSaleRows(prepared, now)).toEqual([]);
    expect(offlinePriceCheckRows(prepared, now)).toEqual([]);
    rules.envelope.safetyLease = safetyLease;
    prepared.queue!.safetyLeaseEvents.push({
      type: 'RECALL_APPLIED',
      occurredAt: issuedAt,
      lease: safetyLease,
      recallVersion: 2,
      recalledBatchIds: [lot.id],
    });
    expect(offlineSaleRows(prepared, now)).toEqual([]);
    expect(offlinePriceCheckRows(prepared, now)).toEqual([]);
  });

  it.each([null, '', 'not-a-date', issuedAt, '2029-12-31T23:59:59.999Z'])(
    'leaves out a lot with expiry %j',
    (receivedExpiresAt) => {
      const prepared = state({ prices: [{ ...lot, receivedExpiresAt }] });
      expect(offlineSaleRows(prepared, now)).toEqual([]);
      expect(offlinePriceCheckRows(prepared, now)).toEqual([]);
    }
  );

  it('includes a lot with one millisecond of shelf life left', () => {
    const receivedExpiresAt = new Date(now + 1).toISOString();
    expect(
      offlineSaleRows(state({ prices: [{ ...lot, receivedExpiresAt }] }), now)[0]?.expiresAt
    ).toBe(receivedExpiresAt);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'leaves out nonpositive or unsafe remaining quota %s',
    (quotaUnits) => {
      const prepared = state({ quotas: [{ ...quota, quotaUnits, consumedUnits: 0 }] });
      expect(offlineSaleRows(prepared, now)).toEqual([]);
      expect(offlinePriceCheckRows(prepared, now)).toHaveLength(1);
    }
  );

  it.each([1, Number.MAX_SAFE_INTEGER])('keeps safe remaining quota %s', (quotaUnits) => {
    expect(
      offlineSaleRows(state({ quotas: [{ ...quota, quotaUnits, consumedUnits: 0 }] }), now)[0]
        ?.unitsLeft
    ).toBe(quotaUnits);
  });

  it('leaves out an exhausted bucket with positive original quota', () => {
    expect(
      offlineSaleRows(state({ quotas: [{ ...quota, consumedUnits: quota.quotaUnits }] }), now)
    ).toEqual([]);
  });

  it('requires both signed catalogue membership and a signed lot price', () => {
    expect(offlineSaleRows(state({ quotas: [] }), now)).toEqual([]);
    expect(offlineSaleRows(state({ prices: [] }), now)).toEqual([]);
    expect(offlineSaleRows(state({ catalog: [] }), now)).toEqual([]);
    expect(offlineSaleRows(state({ prices: [{ ...lot, packLevelId: 'unlisted' }] }), now)).toEqual(
      []
    );
  });

  it('ignores invalid top-level payloads and rows', () => {
    expect(offlineSaleRows(state({ catalog: {} }), now)).toEqual([]);
    expect(offlineSaleRows(state({ prices: {} }), now)).toEqual([]);
    expect(
      offlineSaleRows(
        state({
          catalog: [
            null,
            { ...medicine, presentations: null },
            { ...medicine, presentations: [{ ...presentation, packLevels: null }] },
          ],
        }),
        now
      )
    ).toEqual([]);
    expect(
      offlineSaleRows(
        state({ prices: [null, { ...lot, id: 1 }, { ...lot, packLevelId: null }] }),
        now
      )
    ).toEqual([]);
    expect(
      offlineSaleRows(state({ catalog: [null, false, medicine], prices: [false, null, lot] }), now)
    ).toHaveLength(1);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'refuses pack sizes and printed prices of %s',
    (value) => {
      expect(offlineSaleRows(state({ prices: [{ ...lot, unitsPerPack: value }] }), now)).toEqual(
        []
      );
      expect(offlineSaleRows(state({ prices: [{ ...lot, printedMrpMinor: value }] }), now)).toEqual(
        []
      );
    }
  );

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined])(
    'does not round using an invalid increment %s',
    (roundingIncrementMinor) => {
      expect(
        offlineSaleRows(state({ prices: [{ ...lot, roundingIncrementMinor }] }), now)[0]
      ).toMatchObject({ roundingIncrementMinor: null, packPriceMinor: 103 });
    }
  );

  it.each([undefined, 0])(
    'marks a unit not sellable when its price is zero and the increment is %s',
    (roundingIncrementMinor) => {
      // 5 paisa over 10 units: a loose unit rounds to zero even with no rounding increment.
      const [row] = offlineSaleRows(
        state({ prices: [{ ...lot, printedMrpMinor: 5, roundingIncrementMinor }] }),
        now
      );
      expect(row!.roundingIncrementMinor).toBeNull();
      const loose = row!.saleUnits.find((unit) => unit.canonicalUnitsPerSaleUnit === 1);
      expect(loose?.notSellableReason).toBeTruthy();
      const pack = row!.saleUnits.find((unit) => unit.canonicalUnitsPerSaleUnit === 10);
      expect(pack?.notSellableReason).toBeUndefined();
    }
  );

  it('preserves safe-integer maximum price, pack size, and increment without arithmetic', () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(
      offlineSaleRows(
        state({
          prices: [
            { ...lot, unitsPerPack: max, printedMrpMinor: max, roundingIncrementMinor: max },
          ],
        }),
        now
      )[0]
    ).toMatchObject({ unitsPerPack: max, packPriceMinor: max, roundingIncrementMinor: max });
  });
});

describe('searchOfflineCatalogue', () => {
  const rows = Array.from({ length: 22 }, (_, index) => ({
    ...baseRow,
    medicineName: `Sample Medicine ${index}`,
  }));

  it('matches names regardless of case and surrounding spaces, preserving order and limiting results', () => {
    expect(searchOfflineCatalogue(rows, '  sA  ')).toEqual(rows.slice(0, 20));
    expect(searchOfflineCatalogue(rows, 'MED', 1)).toEqual([rows[0]]);
    expect(searchOfflineCatalogue(rows, 'sample', Number.MAX_SAFE_INTEGER)).toEqual(rows);
    expect(searchOfflineCatalogue(rows, 'tablets')).toEqual([]);
  });

  it.each(['', '   ', ' S '])('returns no rows for the short query %j', (query) => {
    expect(searchOfflineCatalogue(rows, query)).toEqual([]);
  });

  it('returns no rows for empty input or a zero limit', () => {
    expect(searchOfflineCatalogue([], 'sample')).toEqual([]);
    expect(searchOfflineCatalogue(rows, 'sample', 0)).toEqual([]);
  });

  it.each([-1, 1.5, Infinity, NaN])('returns no matches for an invalid maximum of %s', (limit) => {
    expect(searchOfflineCatalogue(rows, 'sample', limit)).toEqual([]);
  });
});

describe('counterOfflineReadiness', () => {
  it('reports no readiness or dates without a cache and queue', () => {
    expect(counterOfflineReadiness({ ...state(), catalog: null, queue: null }, now)).toEqual({
      snapshotsReady: false,
      priceListIssuedAt: null,
      offlineUntil: null,
      receiptNumbersLeft: 0,
      itemsAvailable: 0,
      prepared: false,
    });
  });

  it('reports the oldest issue and first expiry, summing receipt cursors inclusively without subtracting exhausted blocks', () => {
    const prepared = state();
    const tax = prepared.catalog!.snapshots.find((entry) => entry.envelope.kind === 'TAX')!;
    const rules = prepared.catalog!.snapshots.find((entry) => entry.envelope.kind === 'RULES')!;
    tax.envelope.issuedAt = '2029-12-31T00:00:00.000Z';
    rules.envelope.expiresAt = '2030-01-02T00:00:00.000Z';
    prepared.queue!.leases.push(
      { leaseId: 'lease-b', blockStart: 1001, blockEnd: 2000, nextNumber: 1001 },
      { leaseId: 'lease-c', blockStart: 2001, blockEnd: 2001, nextNumber: 2002 },
      { leaseId: 'lease-d', blockStart: 2002, blockEnd: 2002, nextNumber: 2004 }
    );
    expect(counterOfflineReadiness(prepared, now)).toEqual({
      snapshotsReady: true,
      priceListIssuedAt: tax.envelope.issuedAt,
      offlineUntil: rules.envelope.expiresAt,
      receiptNumbersLeft: 1001,
      itemsAvailable: 1,
      prepared: true,
    });
    expect(
      counterOfflineReadiness(prepared, Date.parse(rules.envelope.expiresAt)).snapshotsReady
    ).toBe(false);
  });

  it.each(['CATALOG', 'PRICES', 'TAX', 'RULES', 'LOT_BALANCES'] as const)(
    'is not snapshot-ready without %s',
    (kind) => {
      const prepared = state();
      prepared.catalog!.snapshots = prepared.catalog!.snapshots.filter(
        (entry) => entry.envelope.kind !== kind
      );
      expect(counterOfflineReadiness(prepared, now).snapshotsReady).toBe(false);
    }
  );

  it('requires stock and unissued receipts independently of snapshot readiness', () => {
    const unstocked = state({ quotas: [] });
    expect(counterOfflineReadiness(unstocked, now)).toMatchObject({
      snapshotsReady: true,
      itemsAvailable: 0,
      receiptNumbersLeft: 1,
      prepared: false,
    });
    const spent = state();
    spent.queue!.leases = [{ ...lease, nextNumber: lease.blockEnd + 1 }];
    expect(counterOfflineReadiness(spent, now)).toMatchObject({
      snapshotsReady: true,
      itemsAvailable: 1,
      receiptNumbersLeft: 0,
      prepared: false,
    });
  });
});
