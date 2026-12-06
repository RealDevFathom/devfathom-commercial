import { describe, expect, it } from 'vitest';
import {
  markUnsellableSaleUnits,
  MIS_SIZED_LOT_REASON,
  resolveCounterSaleUnits,
  type PackLevelNode,
} from './counter-pricing';
import { offlineSaleRows } from './counter-offline-catalogue';
import type { CounterRuntimeState, StoredCounterSnapshot } from './counter-offline-runtime';
import { isMisSizedLot, lotPackSizeToday } from './pack-conversion';
import { findPackSizeMismatches, type AuditPackLevel } from './pack-size-audit';

const at = new Date('2026-12-01');
type Dated = PackLevelNode & { effectiveFrom: Date; effectiveTo: Date | null };
const chain = (layout: readonly (readonly [string, number])[]): Dated[] =>
  layout.map(([level, unitsPerParent], index) => ({
    id: level.toLowerCase(),
    level,
    unitsPerParent,
    parentPackLevelId: index === 0 ? null : layout[index - 1]![0].toLowerCase(),
    effectiveFrom: new Date('2020-01-01'),
    effectiveTo: null,
  }));

const box1Strip10Unit10 = chain([
  ['BOX', 1],
  ['STRIP', 10],
  ['UNIT', 10],
]);
const carton1Box5Strip10Unit10 = chain([
  ['CARTON', 1],
  ['BOX', 5],
  ['STRIP', 10],
  ['UNIT', 10],
]);
const carton5Box4Strip10Unit10 = chain([
  ['CARTON', 5],
  ['BOX', 4],
  ['STRIP', 10],
  ['UNIT', 10],
]);

/** The three mis-sized lots the review named: [name, levels, lot level, label, frozen size]. */
const misSized = [
  ['STRIP lot of BOX1 > STRIP10 > UNIT10 frozen at 100', box1Strip10Unit10, 'strip', 'STRIP', 100],
  [
    'BOX lot of CARTON1 > BOX5 > STRIP10 > UNIT10 frozen at 500',
    carton1Box5Strip10Unit10,
    'box',
    'BOX',
    500,
  ],
  [
    'CARTON lot of CARTON5 > BOX4 > STRIP10 > UNIT10 frozen at 2000',
    carton5Box4Strip10Unit10,
    'carton',
    'CARTON',
    2_000,
  ],
] as const;

/** Exactly what a mis-sized lot offers: its sealed pack, and the loose unit refused. */
const sealedOnly = (packLevelId: string, levelLabel: string, unitsPerPack: number) => [
  { kind: 'PACK', packLevelId, levelLabel, canonicalUnitsPerSaleUnit: unitsPerPack },
  {
    kind: 'UNIT',
    packLevelId,
    levelLabel: 'UNIT',
    canonicalUnitsPerSaleUnit: 1,
    notSellableReason: MIS_SIZED_LOT_REASON,
    notSellableCode: 'MIS_SIZED_LOT',
  },
];

describe('T3e: the one mis-sized lot predicate', () => {
  it.each(misSized)('%s is mis-sized', (_name, levels, id, _label, frozen) => {
    expect(isMisSizedLot({ packLevels: levels, packLevelId: id, unitsPerPack: frozen, at })).toBe(
      true
    );
  });

  it.each([
    ['strip at 10', box1Strip10Unit10, 'strip', 10],
    ['box at 100', box1Strip10Unit10, 'box', 100],
    ['box at 100 under a carton of 500', carton1Box5Strip10Unit10, 'box', 100],
    ['carton at 400', carton5Box4Strip10Unit10, 'carton', 400],
    ['unit at 1', box1Strip10Unit10, 'unit', 1],
  ] as const)('a correctly sized lot (%s) is not mis-sized', (_name, levels, id, frozen) => {
    expect(isMisSizedLot({ packLevels: levels, packLevelId: id, unitsPerPack: frozen, at })).toBe(
      false
    );
  });

  it('a lot with no pack level, or a level that is not stored, is not mis-sized', () => {
    for (const packLevelId of [null, undefined, '', 'missing']) {
      expect(
        isMisSizedLot({ packLevels: box1Strip10Unit10, packLevelId, unitsPerPack: 100, at })
      ).toBe(false);
    }
  });

  it('a level no reader can size is not mis-sized (the counter keeps its fallback)', () => {
    // Two children under one box: the counter cannot size it and receiving can.
    const ambiguous: Dated[] = [
      ...chain([['BOX', 10]]),
      { ...chain([['STRIP', 10]])[0]!, id: 'a', parentPackLevelId: 'box' },
      { ...chain([['STRIP', 5]])[0]!, id: 'b', parentPackLevelId: 'box' },
    ];
    const today = lotPackSizeToday({
      packLevels: ambiguous,
      packLevelId: 'box',
      unitsPerPack: 100,
      at,
    });
    expect(today).toMatchObject({ counterUnits: null, misSized: false });
    // A closed level with no effective successor is not sized today at all.
    const closed = [{ ...chain([['BOX', 100]])[0]!, effectiveTo: new Date('2026-01-01') }];
    expect(
      lotPackSizeToday({ packLevels: closed, packLevelId: 'box', unitsPerPack: 50, at })
    ).toEqual({
      effectivePackLevelId: null,
      counterUnits: null,
      receivingUnits: null,
      misSized: false,
    });
  });

  it('agrees with the pack-size audit: every mis-sized lot is listed as LOT_VS_TODAY', () => {
    for (const [, levels, id, , frozen] of misSized) {
      const audit: AuditPackLevel[] = levels.map((level) => ({
        ...level,
        presentationId: 'p1',
        versionGroupId: `g-${level.id}`,
      }));
      const lot = {
        lotId: 'lot',
        branchId: 'b1',
        packLevelId: id,
        batchNumber: 'SYN-1',
        unitsPerPack: frozen,
        onHandUnits: frozen,
      };
      const rows = findPackSizeMismatches({ levels: audit, lots: [lot], at });
      expect(rows.filter((row) => row.lotId === 'lot').map((row) => row.reasons)).toEqual([
        ['LOT_VS_TODAY'],
      ]);
      const correct = {
        ...lot,
        unitsPerPack: lotPackSizeToday({ ...lot, packLevels: levels, at }).receivingUnits!,
      };
      expect(findPackSizeMismatches({ levels: audit, lots: [correct], at })).toEqual([]);
      expect(
        isMisSizedLot({
          packLevels: levels,
          packLevelId: id,
          unitsPerPack: correct.unitsPerPack,
          at,
        })
      ).toBe(false);
    }
  });
});

describe('T3e: the online counter offers a mis-sized lot only as its sealed pack', () => {
  it.each(misSized)('%s offers exactly its sealed pack', (_name, levels, id, label, frozen) => {
    const resolved = resolveCounterSaleUnits({
      packLevels: levels,
      lotPackLevelId: id,
      lotPackLevelLabel: label,
      lotUnitsPerPack: frozen,
      dosageForm: 'tablet',
      at,
    });
    expect(resolved).toEqual({ saleUnits: sealedOnly(id, label, frozen), packMismatch: null });
    expect(resolved.saleUnits.filter((option) => !option.notSellableReason)).toEqual([
      { kind: 'PACK', packLevelId: id, levelLabel: label, canonicalUnitsPerSaleUnit: frozen },
    ]);
    // Pricing keeps the mis-sized reason rather than replacing it.
    expect(
      markUnsellableSaleUnits(resolved.saleUnits, {
        printedMrpMinor: 10_000,
        unitsPerPack: frozen,
      })
    ).toEqual(sealedOnly(id, label, frozen));
  });

  it('even when other lots FEFO may draw on are correctly sized', () => {
    const resolved = resolveCounterSaleUnits({
      packLevels: box1Strip10Unit10,
      lotPackLevelId: 'strip',
      lotPackLevelLabel: 'STRIP',
      lotUnitsPerPack: 100,
      otherLotUnitsPerPack: [10, 10],
      dosageForm: 'tablet',
      at,
    });
    expect(resolved.saleUnits).toEqual(sealedOnly('strip', 'STRIP', 100));
  });

  it('a correctly sized strip lot still offers its strip and the loose tablet', () => {
    const resolved = resolveCounterSaleUnits({
      packLevels: box1Strip10Unit10,
      lotPackLevelId: 'strip',
      lotPackLevelLabel: 'STRIP',
      lotUnitsPerPack: 10,
      dosageForm: 'tablet',
      at,
    });
    expect(resolved.saleUnits).toEqual([
      { kind: 'PACK', packLevelId: 'strip', levelLabel: 'STRIP', canonicalUnitsPerSaleUnit: 10 },
      { kind: 'UNIT', packLevelId: 'unit', levelLabel: 'UNIT', canonicalUnitsPerSaleUnit: 1 },
    ]);
  });
});

// The offline counter reads the same signed snapshots the runtime verified.
const issuedAt = '2030-01-01T00:00:00.000Z';
const now = Date.parse(issuedAt);
const scope = { organizationId: 'synthetic-org', branchId: 'synthetic-branch', deviceId: 'c1' };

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
      expiresAt: '2030-01-03T00:00:00.000Z',
      safetyLease: {
        issuedAt,
        expiresAt: '2030-01-03T00:00:00.000Z',
        recallVersion: 1,
        licenceVersion: 1,
        ruleVersion: 1,
        recalledBatchIds: [],
      },
      version: 1,
      signingKeyId: 'test-key',
      payloadHash: '0'.repeat(64),
    },
  };
}

function offlineState(levels: readonly Dated[], packLevelId: string, unitsPerPack: number) {
  // Signed snapshots carry dates as ISO strings.
  const packLevels = levels.map((level) => ({
    ...level,
    effectiveFrom: level.effectiveFrom.toISOString(),
    effectiveTo: null,
  }));
  const medicine = {
    id: 'medicine-a',
    productName: 'Synthetic Alpha',
    presentations: [
      { id: 'presentation-a', presentation: 'Synthetic tablets', dosageForm: 'TABLET', packLevels },
    ],
  };
  const lot = {
    id: 'lot-a',
    packLevelId,
    unitsPerPack,
    printedMrpMinor: 10_000,
    receivedExpiresAt: '2030-02-01T00:00:00.000Z',
    roundingIncrementMinor: 1,
    batchNumber: 'SYN-A',
  };
  return {
    scope,
    schemaVersion: 1,
    catalog: {
      snapshotPublicKey: 'test-key',
      snapshots: [
        snapshot('CATALOG', [medicine]),
        snapshot('PRICES', [lot]),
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
      leases: [{ leaseId: 'lease-a', blockStart: 1, blockEnd: 1000, nextNumber: 1000 }],
      quotas: [
        {
          inventoryLotId: lot.id,
          stockLocationId: 'shelf-a',
          quotaUnits: unitsPerPack,
          consumedUnits: 0,
        },
      ],
      safetyLeaseEvents: [],
    },
  } as CounterRuntimeState;
}

describe('T3e: the offline counter offers a mis-sized lot only as its sealed pack', () => {
  it.each(misSized)('%s offers exactly its sealed pack', (_name, levels, id, label, frozen) => {
    const rows = offlineSaleRows(offlineState(levels, id, frozen), now);
    expect(rows.map((row) => row.saleUnits)).toEqual([sealedOnly(id, label, frozen)]);
  });

  it('a correctly sized strip lot still offers its strip and the loose tablet', () => {
    const rows = offlineSaleRows(offlineState(box1Strip10Unit10, 'strip', 10), now);
    expect(rows.map((row) => row.saleUnits)).toEqual([
      [
        { kind: 'PACK', packLevelId: 'strip', levelLabel: 'STRIP', canonicalUnitsPerSaleUnit: 10 },
        { kind: 'UNIT', packLevelId: 'unit', levelLabel: 'UNIT', canonicalUnitsPerSaleUnit: 1 },
      ],
    ]);
  });
});
