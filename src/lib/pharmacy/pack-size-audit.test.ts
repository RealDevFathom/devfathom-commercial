import { describe, expect, it } from 'vitest';

import {
  auditFailureMessage,
  findPackSizeMismatches,
  findZeroPriceRows,
  resolvePackSizes,
  type AuditPackLevel,
} from './pack-size-audit';

const AT = new Date('2026-06-01T00:00:00Z');
const START = new Date('2026-01-01T00:00:00Z');

function level(
  id: string,
  levelName: string,
  unitsPerParent: number,
  parent: string | null,
  extra: Partial<AuditPackLevel> = {}
): AuditPackLevel {
  return {
    id,
    presentationId: 'p1',
    versionGroupId: `g-${id}`,
    level: levelName,
    unitsPerParent,
    parentPackLevelId: parent,
    effectiveFrom: START,
    effectiveTo: null,
    ...extra,
  };
}

// BOX of 10 STRIPs of 10 UNITs → the box holds 100 (a child's unitsPerParent counts it per parent).
const consistent = [
  level('box', 'BOX', 1, null),
  level('strip', 'STRIP', 10, 'box'),
  level('unit', 'UNIT', 10, 'strip'),
];

describe('pack size audit', () => {
  it('reports nothing for a consistent hierarchy and a lot at the resolved size', () => {
    expect(resolvePackSizes(consistent, 'box', AT)).toEqual({
      counterUnits: 100,
      receivingUnits: 100,
    });
    const lots = [
      {
        lotId: 'l1',
        branchId: 'b1',
        packLevelId: 'box',
        batchNumber: 'A',
        unitsPerPack: 100,
        onHandUnits: 5,
      },
    ];
    expect(findPackSizeMismatches({ levels: consistent, lots, at: AT })).toEqual([]);
  });

  it('flags a lot whose frozen size differs from today', () => {
    const lots = [
      {
        lotId: 'l1',
        branchId: 'b1',
        packLevelId: 'box',
        batchNumber: 'A',
        unitsPerPack: 50,
        onHandUnits: 7,
      },
    ];
    const [row] = findPackSizeMismatches({ levels: consistent, lots, at: AT });
    expect(row).toMatchObject({
      lotId: 'l1',
      counterUnits: 100,
      receivingUnits: 100,
      lotUnitsPerPack: 50,
      onHandUnits: 7,
      reasons: ['LOT_VS_TODAY'],
    });
  });

  it('flags a lot on a pack level that is no longer effective and has no successor', () => {
    const levels = [
      level('box', 'BOX', 100, null, { effectiveTo: new Date('2026-03-01T00:00:00Z') }),
    ];
    const lots = [
      {
        lotId: 'l1',
        branchId: 'b1',
        packLevelId: 'box',
        batchNumber: null,
        unitsPerPack: 100,
        onHandUnits: 1,
      },
    ];
    const rows = findPackSizeMismatches({ levels, lots, at: AT });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      counterUnits: null,
      receivingUnits: null,
      reasons: ['LOT_VS_TODAY'],
    });
  });

  it('follows a revised level to its effective successor', () => {
    const levels = [
      level('old', 'BOX', 50, null, {
        versionGroupId: 'g',
        effectiveTo: new Date('2026-03-01T00:00:00Z'),
      }),
      level('new', 'BOX', 100, null, {
        versionGroupId: 'g',
        effectiveFrom: new Date('2026-03-01T00:00:00Z'),
      }),
    ];
    const lots = [
      {
        lotId: 'l1',
        branchId: 'b1',
        packLevelId: 'old',
        batchNumber: 'A',
        unitsPerPack: 50,
        onHandUnits: 3,
      },
    ];
    const [row] = findPackSizeMismatches({ levels, lots, at: AT });
    expect(row).toMatchObject({ counterUnits: 100, receivingUnits: 100, lotUnitsPerPack: 50 });
  });

  it('flags a pack the counter and receiving size differently', () => {
    // A parent with two children is ambiguous to the counter but receiving picks one deterministically.
    const levels = [
      level('box', 'BOX', 10, null),
      level('a', 'STRIP', 10, 'box'),
      level('b', 'STRIP', 5, 'box'),
    ];
    const rows = findPackSizeMismatches({ levels, lots: [], at: AT });
    const box = rows.find((r) => r.packLevelId === 'box');
    expect(box).toMatchObject({
      counterUnits: null,
      receivingUnits: 100,
      reasons: ['COUNTER_VS_RECEIVING'],
    });
  });

  it('finds prices whose unit price rounds to zero, and leaves sound prices alone', () => {
    const rows = findZeroPriceRows({
      levels: consistent,
      at: AT,
      prices: [
        {
          source: 'PRINTED_MRP_RULE',
          id: 'r1',
          packLevelId: 'box',
          scope: 'A',
          field: 'printedMrpMinor',
          packPriceMinor: 50,
          roundingIncrementMinor: 1,
        },
        {
          source: 'PRINTED_MRP_RULE',
          id: 'r2',
          packLevelId: 'box',
          scope: 'B',
          field: 'printedMrpMinor',
          packPriceMinor: 10000,
          roundingIncrementMinor: 1,
        },
        {
          source: 'PACK_PRICE',
          id: 'p1',
          packLevelId: 'box',
          scope: null,
          field: 'sellingPriceMinor',
          packPriceMinor: 0,
          roundingIncrementMinor: 1,
        },
        {
          source: 'PRINTED_MRP_RULE',
          id: 'r3',
          packLevelId: 'box',
          scope: 'C',
          field: 'printedMrpMinor',
          packPriceMinor: 10000,
          roundingIncrementMinor: 200,
        },
      ],
    });
    expect(rows.map((r) => r.id)).toEqual(['r1', 'p1', 'r3']);
    expect(rows[0]!.zeroUnits).toEqual(['UNIT (1 units)']);
    expect(rows[1]!.zeroUnits.length).toBe(3);
  });
});

describe('auditFailureMessage', () => {
  const secret = 'postgresql://audit_user:s3cr3t-pw@db.internal.example:5432/prod';

  it('never contains the URL, host, user or password, only the class name', () => {
    class ConnectionRefused extends Error {}
    const message = auditFailureMessage(
      new ConnectionRefused(`connect failed for ${secret} (password s3cr3t-pw)`)
    );
    expect(message).toContain('ConnectionRefused');
    for (const leak of [secret, 's3cr3t-pw', 'audit_user', 'db.internal.example', 'postgresql://'])
      expect(message).not.toContain(leak);
  });

  it('is fixed for malformed input errors and non-errors', () => {
    expect(auditFailureMessage(new TypeError(`Invalid URL: ${secret}`))).toContain('TypeError');
    expect(auditFailureMessage(new TypeError(`Invalid URL: ${secret}`))).not.toContain('s3cr3t');
    expect(auditFailureMessage(secret)).toContain('UnknownError');
    expect(auditFailureMessage(secret)).not.toContain('s3cr3t');
  });
});
