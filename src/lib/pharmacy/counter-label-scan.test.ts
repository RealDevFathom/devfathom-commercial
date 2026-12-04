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
    ['EMPTY', 'none of it is on hand'],
    ['UNAUTHORIZED', 'it is not sellable'],
  ] as const)('blocks %s before checking FEFO, even with units on hand', (blockedBy, reason) => {
    expect(
      counterLabelScanDecision({
        labelLot: { ...scanned, blockedBy },
        recommendedLotId: scanned.inventoryLotId,
      })
    ).toEqual({
      kind: 'BLOCKED',
      message: `Batch SAMPLE-01 on this shelf label cannot be sold: ${reason}. Remove the sticker and check the shelf.`,
    });
  });

  it.each([0, -1])('blocks %s units even without a recorded block reason', (sellableUnits) => {
    expect(
      counterLabelScanDecision({
        labelLot: { ...scanned, sellableUnits },
        recommendedLotId: 'synthetic-earlier-lot',
      })
    ).toEqual({
      kind: 'BLOCKED',
      message:
        'Batch SAMPLE-01 on this shelf label cannot be sold: none of it is on hand. Remove the sticker and check the shelf.',
    });
  });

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
    ).toMatchObject({
      kind: 'BLOCKED',
      message: expect.stringContaining('Batch not recorded on this shelf label'),
    });
  });
});
