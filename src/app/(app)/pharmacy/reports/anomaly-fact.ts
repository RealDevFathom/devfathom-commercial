import { anomalyExplanation } from '@/lib/pharmacy/anomaly-signals';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';

const labels: Readonly<Record<string, string>> = {
  expectedUnits: 'Expected units',
  countedUnits: 'Counted units',
  missingUnits: 'Missing units',
  approvedThresholdUnits: 'Approved unit limit',
  affectedLines: 'Affected lines',
  approvedOverrideLines: 'Lines with approved overrides',
  grossMinor: 'Gross amount',
  discountMinor: 'Discount',
  discountRateBps: 'Discount rate',
  thresholdLines: 'Line threshold',
  thresholdRateBps: 'Review rate',
  voidEvents: 'Total voids',
  lineVoids: 'Line voids',
  lineVoidNetMinor: 'Value removed from lines',
  completedSales: 'Completed sales',
  voidRateBps: 'Void rate',
  thresholdEvents: 'Void threshold',
  unmatchedRefunds: 'Unmatched refunds',
  unmatchedAmountMinor: 'Unmatched refund amount',
  thresholdRefunds: 'Refund threshold',
  expectedMinor: 'Expected cash',
  countedMinor: 'Counted cash',
  varianceMinor: 'Cash difference',
  varianceRateBps: 'Cash difference rate',
  materialityMinor: 'Review amount',
  tenderNetMinor: 'Net cash payments',
  closeExpectedMinor: 'Expected cash at close',
  mismatchMinor: 'Payment difference',
  mismatchRateBps: 'Payment difference rate',
  currentUnitCostMinor: 'Current unit cost',
  trailingUnitCostMinor: 'Earlier average unit cost',
  driftMinor: 'Unit cost change',
  driftRateBps: 'Unit cost change rate',
  comparisonReceipts: 'Earlier receipts',
};

export function anomalyRateDisplay(
  kind: string,
  facts: Record<string, number>,
  explanation: string
) {
  // The detector records zero basis points when there is no expected cash to divide by.
  if (kind === 'CASH_VARIANCE' && facts.expectedMinor === 0 && facts.varianceRateBps === 0) {
    return {
      unavailableRate: 'varianceRateBps',
      explanation: anomalyExplanation(kind, facts, explanation),
    };
  }
  if (kind === 'TENDER_MISMATCH' && facts.closeExpectedMinor === 0 && facts.mismatchRateBps === 0) {
    return { unavailableRate: 'mismatchRateBps', explanation };
  }
  return { unavailableRate: undefined, explanation };
}

export function formatAnomalyFact(
  key: string,
  value: number,
  money: (minor: number) => string,
  unavailableRate?: string
) {
  // Only interpret units for known evidence fields. Keep unfamiliar facts readable as recorded.
  if (!Object.hasOwn(labels, key) || !Number.isSafeInteger(value)) {
    return { label: key, value: String(value) };
  }
  const label = labels[key];
  if (key === unavailableRate && value === 0) {
    return { label, value: 'Unavailable (expected cash is zero)' };
  }
  if (key.endsWith('Minor')) return { label, value: money(value) };
  // One basis point is one hundredth of a percent.
  if (key.endsWith('Bps')) return { label, value: `${formatMinor(value)}%` };
  return { label, value: String(value) };
}
