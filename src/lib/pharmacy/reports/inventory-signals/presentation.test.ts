import { describe, expect, it } from 'vitest';

import { evaluateStockSignals } from '../../stock-signals';
import { presentInventorySignals } from './presentation';

const scope = { organizationId: 'org-a', branchId: 'branch-a' };
const at = new Date('2026-10-08T08:00:00Z');

function stockouts(...medicineIds: string[]) {
  return evaluateStockSignals({
    ...scope,
    at,
    sourceObservedAt: at,
    lots: [],
    inbound: [],
    countVariances: [],
    safetyStocks: medicineIds.map((medicineId) => ({
      medicineId,
      approvedAt: at,
      coverageDays: 30,
      safetyStockUnits: 5,
    })),
  }).map((signal) => ({ ...scope, ...signal }));
}

function received(...medicineIds: string[]) {
  return { ...scope, receivedMedicineIds: new Set(medicineIds) };
}

describe('inventory report stock history', () => {
  it('omits a catalogue-only item while keeping an exhausted item at zero on hand', () => {
    const signals = stockouts('catalogue-only', 'sold-through');
    expect(signals.map((row) => [row.kind, row.onHandUnits])).toEqual([
      ['STOCKOUT', 0],
      ['STOCKOUT', 0],
    ]);
    const report = presentInventorySignals({
      ...scope,
      signals,
      history: received('sold-through'),
    });
    expect(report.signals.map((row) => row.medicineId)).toEqual(['sold-through']);
    expect(report.signals[0]).toEqual({
      medicineId: 'sold-through',
      kind: 'STOCKOUT',
      neededUnits: 5,
      explanation: signals[1].explanation,
    });
    expect(report.stockoutCount).toBe(1);
    expect(report.guidance).toBeNull();
    expect(signals).toHaveLength(2);
  });

  it('guides a new pharmacy even before its first signal evaluation', () => {
    const report = presentInventorySignals({ ...scope, signals: null, history: received() });
    expect(report.guidance).toContain('Import opening stock');
    expect(report.stockoutCount).toBeNull();
    expect(report.signals).toEqual([]);
  });

  it('suppresses catalogue-only stockouts after an evaluation without receipts', () => {
    const report = presentInventorySignals({
      ...scope,
      signals: stockouts('a', 'b'),
      history: received(),
    });
    expect(report.guidance).toContain('record the first delivery');
    expect(report.signals).toEqual([]);
    expect(report.stockoutCount).toBe(0);
  });

  it('keeps a known zero distinct from a missing evaluation at an established pharmacy', () => {
    const input = { ...scope, history: received('a') };
    expect(presentInventorySignals({ ...input, signals: [] })).toEqual({
      guidance: null,
      signals: [],
      stockoutCount: 0,
    });
    const missing = presentInventorySignals({ ...input, signals: null });
    expect(missing.stockoutCount).toBeNull();
    expect(missing.guidance).toContain('signals are unavailable');
  });

  it('keeps unrelated alerts when history cannot confirm any stockout', () => {
    const [stockout] = stockouts('a');
    const report = presentInventorySignals({
      ...scope,
      history: null,
      signals: [
        stockout,
        { ...stockout, kind: 'PROJECTED_STOCKOUT' },
        { ...scope, medicineId: 'b', kind: 'RECALL', explanation: 'Recall', neededUnits: 0 },
      ],
    });
    expect(report.stockoutCount).toBeNull();
    expect(report.guidance).toContain('history is unavailable');
    expect(report.signals.map((row) => row.kind)).toEqual(['RECALL']);
  });

  it('does not count projected shortages as current stockouts', () => {
    const report = presentInventorySignals({
      ...scope,
      history: received('a'),
      signals: stockouts('a', 'b').map((row) => ({ ...row, kind: 'PROJECTED_STOCKOUT' })),
    });
    expect(report.signals.map((row) => row.medicineId)).toEqual(['a']);
    expect(report.stockoutCount).toBe(0);
  });

  it.each([{ branchId: 'branch-b' }, { organizationId: 'org-b' }])(
    'rejects signals or receipts from a different scope %o',
    (other) => {
      const signals = stockouts('a');
      const history = received('a');
      expect(() =>
        presentInventorySignals({ ...scope, history: { ...history, ...other }, signals })
      ).toThrow(RangeError);
      expect(() =>
        presentInventorySignals({ ...scope, history, signals: [{ ...signals[0], ...other }] })
      ).toThrow(RangeError);
    }
  );
});
