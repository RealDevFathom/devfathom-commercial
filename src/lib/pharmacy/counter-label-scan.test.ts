import { describe, expect, it } from 'vitest';
import type { CounterLabelLot } from './counter';
import { counterLabelScanDecision } from './counter-label-scan';

const scanned: CounterLabelLot = {
  inventoryLotId: 'synthetic-label-lot',
  batchNumber: '  SAMPLE-01  ',
  expiresAt: null,
  printedMrpMinor: 100,
  sellableUnits: 1,
  blockedBy: null,
};

describe('counterLabelScanDecision', () => {
  it.each([undefined, null])('leaves an ordinary search row alone (%s)', (labelLot) => {
    expect(
      counterLabelScanDecision({ labelLot, recommendedLotId: scanned.inventoryLotId })
    ).toEqual({ kind: 'NONE' });
  });

  it.each([1, Number.MAX_SAFE_INTEGER])(
    'accepts the recommended lot with %s units',
    (sellableUnits) => {
      expect(
        counterLabelScanDecision({
          labelLot: { ...scanned, sellableUnits },
          recommendedLotId: scanned.inventoryLotId,
        })
      ).toEqual({ kind: 'FEFO' });
    }
  );

  it.each(['synthetic-earlier-lot', null])(
    'stages the exact scanned lot as an override with recommendation %s',
    (recommendedLotId) => {
      expect(counterLabelScanDecision({ labelLot: scanned, recommendedLotId })).toEqual({
        kind: 'OVERRIDE',
        inventoryLotId: scanned.inventoryLotId,
        message:
          'Shelf label batch SAMPLE-01 is not the batch FEFO sells first. Enter a reason to sell it, or choose a different batch.',
      });
    }
  );

  it.each([
    ['EXPIRED', 'it has expired'],
    ['RECALLED', 'it is recalled'],
    ['QUARANTINED', 'it is quarantined'],
    ['DAMAGED', 'it is recorded as damaged'],
    ['DESTROYED', 'it is recorded as destroyed'],
    ['IN_TRANSIT', 'it is in transit'],
    ['RETURNED_TO_SUPPLIER', 'it is held for return to the supplier'],
    ['UNRECEIVED', 'it has not been received'],
    ['UNAUTHORIZED', 'it is not sellable'],
  ] as const)('keeps the %s warning ahead of FEFO and the unit count', (blockedBy, reason) => {
    for (const sellableUnits of [scanned.sellableUnits, 0]) {
      expect(
        counterLabelScanDecision({
          labelLot: { ...scanned, blockedBy, sellableUnits },
          recommendedLotId: scanned.inventoryLotId,
        })
      ).toEqual({
        kind: 'BLOCKED',
        message: `Batch SAMPLE-01 on this shelf label cannot be sold: ${reason}. Remove the sticker and check the shelf.`,
      });
    }
  });

  it.each([
    ['EMPTY', 1, scanned.inventoryLotId],
    ['EMPTY', 0, 'synthetic-earlier-lot'],
    [null, 0, 'synthetic-earlier-lot'],
    [null, -1, 'synthetic-earlier-lot'],
  ] as const)(
    'blocks unavailable stock without removing the sticker (%s, %s units)',
    (blockedBy, sellableUnits, recommendedLotId) => {
      const decision = counterLabelScanDecision({
        labelLot: { ...scanned, blockedBy, sellableUnits },
        recommendedLotId,
      });
      expect(decision).toEqual({
        kind: 'BLOCKED',
        message:
          'Batch SAMPLE-01 on this shelf label cannot be sold. Check available stock and reservations for this lot.',
      });
      expect(decision).not.toMatchObject({ message: expect.stringMatching(/remove the sticker/i) });
    }
  );

  it.each([null, '', '  '])('does not invent a batch number for %j', (batchNumber) => {
    const labelLot = { ...scanned, batchNumber };
    expect(counterLabelScanDecision({ labelLot, recommendedLotId: null })).toMatchObject({
      kind: 'OVERRIDE',
      message: expect.stringContaining('Shelf label Batch not recorded'),
    });
    expect(
      counterLabelScanDecision({
        labelLot: { ...labelLot, sellableUnits: 0 },
        recommendedLotId: null,
      })
    ).toEqual({
      kind: 'BLOCKED',
      message:
        'Batch not recorded on this shelf label cannot be sold. Check available stock and reservations for this lot.',
    });
  });
});
