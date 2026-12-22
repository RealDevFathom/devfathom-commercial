import { describe, expect, it } from 'vitest';

import {
  detectPharmacyAnomalies,
  PHARMACY_ANOMALY_POLICY,
  type AnomalyFactSet,
} from './anomaly-signals';

const NOW = new Date('2026-09-04T12:00:00.000Z');
const START = new Date('2026-09-01T00:00:00.000Z');
const END = new Date('2026-09-05T00:00:00.000Z');
const empty = (): AnomalyFactSet => ({
  shrinkage: [],
  discountOverride: [],
  staffVoid: [],
  ghostReturn: [],
  cashVariance: [],
  tenderMismatch: [],
  purchasePriceDrift: [],
});
const detect = (facts: AnomalyFactSet, computedAt = NOW) =>
  detectPharmacyAnomalies(facts, { windowStart: START, windowEnd: END, computedAt });

describe('AI-04 deterministic anomaly thresholds and explanations', () => {
  it('does not report any signal for a clean synthetic fixture', () => {
    const facts = empty();
    facts.staffVoid.push({
      branchId: 'branch_1',
      userId: 'cashier_1',
      voidEvents: 0,
      completedSales: 40,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    facts.discountOverride.push({
      branchId: 'branch_1',
      userId: 'cashier_1',
      affectedLines: 1,
      approvedOverrideLines: 0,
      grossMinor: 100_000,
      discountMinor: 500,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    facts.ghostReturn.push({
      branchId: 'branch_1',
      userId: 'cashier_1',
      unmatchedRefunds: 0,
      unmatchedAmountMinor: 0,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    facts.cashVariance.push({
      closeId: 'close_1',
      branchId: 'branch_1',
      userId: 'cashier_1',
      businessDate: '2026-09-04',
      expectedMinor: 1_000_000,
      countedMinor: 1_000_000,
      varianceMinor: 0,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    facts.tenderMismatch.push({
      closeId: 'close_1',
      branchId: 'branch_1',
      userId: 'cashier_1',
      businessDate: '2026-09-04',
      tenderNetMinor: 1_000_000,
      closeExpectedMinor: 1_000_000,
      mismatchMinor: 0,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    expect(detect(facts)).toEqual([]);
  });

  it('raises shrinkage only above the approved count threshold', () => {
    const facts = empty();
    facts.shrinkage.push({
      countLineId: 'line_1',
      branchId: 'branch_1',
      userId: 'cashier_1',
      medicineId: 'med_1',
      batchId: 'batch_1',
      expectedUnits: 100,
      countedUnits: 94,
      varianceUnits: -6,
      approvedThresholdUnits: 5,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    const signal = detect(facts)[0]!;
    expect(signal.kind).toBe('SHRINKAGE');
    expect(signal.exactNumbers).toMatchObject({ missingUnits: 6, approvedThresholdUnits: 5 });
    expect(signal.explanation).toContain('100 expected, 94 counted');
    expect(signal.explanation).toContain('does not assign blame');
    facts.shrinkage[0]!.countedUnits = 95;
    facts.shrinkage[0]!.varianceUnits = -5;
    expect(detect(facts)).toEqual([]);
  });

  it('requires both the discount event-count and rate thresholds', () => {
    const facts = empty();
    facts.discountOverride.push({
      branchId: 'branch_1',
      userId: 'user_1',
      affectedLines: 3,
      approvedOverrideLines: 2,
      grossMinor: 100_000,
      discountMinor: 10_000,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    const signal = detect(facts)[0]!;
    expect(signal.exactNumbers).toMatchObject({ affectedLines: 3, discountRateBps: 1_000 });
    expect(signal.explanation).toContain('not a staff ranking or finding of misconduct');
    facts.discountOverride[0]!.affectedLines = 2;
    expect(detect(facts)).toEqual([]);
  });

  it('flags the bounded unmatched-refund event pattern without alleging misconduct', () => {
    const facts = empty();
    facts.ghostReturn.push({
      branchId: 'branch_1',
      userId: 'user_1',
      unmatchedRefunds: 2,
      unmatchedAmountMinor: 25_000,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    const signal = detect(facts)[0]!;
    expect(signal.kind).toBe('GHOST_RETURN');
    expect(signal.explanation).toContain('no matching stock-return record');
    expect(signal.explanation).toContain('does not imply misconduct');
    facts.ghostReturn[0]!.unmatchedRefunds = 1;
    expect(detect(facts)).toEqual([]);
  });

  it('flags per-staff void frequency and leaves a clean staff fixture clear', () => {
    const facts = empty();
    facts.staffVoid.push({
      branchId: 'branch_1',
      userId: 'cashier_1',
      voidEvents: 2,
      completedSales: 18,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    expect(detect(facts)[0]).toMatchObject({
      kind: 'VOID_ABUSE',
      scope: { userId: 'cashier_1' },
      exactNumbers: { voidRateBps: 1_000 },
    });
    facts.staffVoid[0]!.voidEvents = 1;
    facts.staffVoid[0]!.completedSales = 99;
    expect(detect(facts)).toEqual([]);
  });

  it('explains what the void count is made of, and how a changed line counts (DEV-1004)', () => {
    const facts = empty();
    facts.staffVoid.push({
      branchId: 'branch_1',
      userId: 'cashier_1',
      voidEvents: 3,
      lineVoids: 2,
      lineVoidNetMinor: 45_000,
      completedSales: 7,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    const [signal] = detect(facts);
    expect(signal).toMatchObject({
      kind: 'VOID_ABUSE',
      exactNumbers: { voidEvents: 3, lineVoids: 2, lineVoidNetMinor: 45_000 },
    });
    expect(signal!.explanation).toContain(
      '1 is a whole bill voided and 2 are lines this person took units off, PKR 450.00 in all.'
    );
    expect(signal!.explanation).toContain('Each change counts against the person who made it');
    expect(signal!.explanation).toContain(
      'lowering a quantity and raising it again yourself is not a void, and nor is selling the same units as loose tablets'
    );
    expect(signal!.explanation).toContain(
      'A removed line always counts in full; raising or adding another line does not offset it.'
    );
  });

  it('uses the greater absolute/proportional cash materiality threshold', () => {
    const facts = empty();
    facts.cashVariance.push({
      closeId: 'close_1',
      branchId: 'branch_1',
      userId: 'cashier_1',
      businessDate: '2026-09-04',
      expectedMinor: 20_000_000,
      countedMinor: 20_200_000,
      varianceMinor: 200_000,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    const signal = detect(facts)[0]!;
    expect(signal.exactNumbers).toMatchObject({ materialityMinor: 200_000, varianceRateBps: 100 });
    expect(signal.explanation).toContain('no posting is created');
    facts.cashVariance[0]!.varianceMinor = 199_999;
    expect(detect(facts)).toEqual([]);
  });

  it('compares receipt cost only after the minimum same-medicine/pack history', () => {
    const facts = empty();
    facts.purchasePriceDrift.push({
      receiptLineId: 'receipt_line_1',
      branchId: 'branch_1',
      supplierId: 'supplier_1',
      medicineId: 'med_1',
      packLevelId: 'pack_1',
      batchId: 'batch_1',
      currentUnitCostMinor: 120,
      trailingUnitCostMinor: 100,
      comparisonReceipts: 2,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    const signal = detect(facts)[0]!;
    expect(signal.exactNumbers).toMatchObject({ driftMinor: 20, driftRateBps: 2_000 });
    expect(signal.estimateMethod).toContain('same medicine and pack');
    expect(signal.estimateWindow).toContain('Trailing 30 days');
    expect(signal.estimateExclusions).toContain('draft/reversed');
    expect(signal.estimateConfidence).toBe('LOW');
    facts.purchasePriceDrift[0]!.comparisonReceipts = 1;
    expect(detect(facts)).toEqual([]);
  });

  it('flags tender evidence that materially differs from the close per closing staff member', () => {
    const facts = empty();
    facts.tenderMismatch.push({
      closeId: 'close_1',
      branchId: 'branch_1',
      userId: 'cashier_1',
      businessDate: '2026-09-04',
      tenderNetMinor: 900_000,
      closeExpectedMinor: 1_000_000,
      mismatchMinor: -100_000,
      occurredAt: NOW,
      sourceObservedAt: NOW,
    });
    expect(detect(facts)[0]).toMatchObject({
      kind: 'TENDER_MISMATCH',
      scope: { userId: 'cashier_1' },
      exactNumbers: { mismatchMinor: -100_000 },
    });
    facts.tenderMismatch[0]!.tenderNetMinor = 999_999;
    facts.tenderMismatch[0]!.mismatchMinor = -1;
    expect(detect(facts)).toEqual([]);
  });

  it('marks qualifying evidence unusable instead of open when its source is stale', () => {
    const facts = empty();
    facts.ghostReturn.push({
      branchId: 'branch_1',
      userId: 'user_1',
      unmatchedRefunds: 2,
      unmatchedAmountMinor: 25_000,
      occurredAt: START,
      sourceObservedAt: START,
    });
    const signal = detect(
      facts,
      new Date(START.getTime() + (PHARMACY_ANOMALY_POLICY.freshnessSeconds + 1) * 1_000)
    )[0]!;
    expect(signal.status).toBe('STALE');
    expect(signal.explanation).toMatch(/^Unusable until refreshed:/);
  });
});

describe('cash close explanations', () => {
  const close = {
    closeId: 'close_1',
    branchId: 'branch_1',
    userId: 'cashier_1',
    businessDate: '2026-09-04',
    occurredAt: NOW,
    sourceObservedAt: NOW,
  };

  it('cash rate omits zero-base percentages at detection', () => {
    const facts = empty();
    const amounts = { expectedMinor: 0, countedMinor: 100_001, varianceMinor: 100_001 };
    facts.cashVariance.push({ ...close, ...amounts });
    const signals = detect(facts);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      kind: 'CASH_VARIANCE',
      status: 'OPEN',
      severity: 'REVIEW',
      exactNumbers: { ...amounts, varianceRateBps: 0, materialityMinor: 100_000 },
      explanation:
        'The 2026-09-04 close counted PKR 1000.01 against PKR 0.00 expected, a PKR 1000.01 variance. Review the close evidence; no posting is created by this signal.',
    });
  });

  it('cash rate retains signed bases and tender evidence', () => {
    const facts = empty();
    facts.cashVariance.push(
      { ...close, expectedMinor: 1_000_000, countedMinor: 875_000, varianceMinor: -125_000 },
      {
        ...close,
        closeId: 'close_2',
        expectedMinor: -1_000_000,
        countedMinor: 0,
        varianceMinor: 1_000_000,
      }
    );
    facts.tenderMismatch.push({
      ...close,
      tenderNetMinor: 125_000,
      closeExpectedMinor: 0,
      mismatchMinor: 125_000,
    });
    expect(detect(facts)).toMatchObject([
      {
        exactNumbers: { varianceRateBps: 1_250 },
        explanation: expect.stringContaining(
          'against PKR 10000.00 expected, a PKR -1250.00 variance (12.50%).'
        ),
      },
      {
        exactNumbers: { varianceRateBps: 10_000 },
        explanation: expect.stringContaining(
          'against PKR -10000.00 expected, a PKR 10000.00 variance (100.00%).'
        ),
      },
      {
        kind: 'TENDER_MISMATCH',
        exactNumbers: { mismatchMinor: 125_000, closeExpectedMinor: 0, mismatchRateBps: 0 },
        explanation:
          'Net cash tender evidence for 2026-09-04 is PKR 1250.00, while the final close expects PKR 0.00 after removing opening floats and paid-in/out adjustments, a PKR 1250.00 mismatch. Review tender and close audit records; this signal does not change the close.',
      },
    ]);
  });
});
