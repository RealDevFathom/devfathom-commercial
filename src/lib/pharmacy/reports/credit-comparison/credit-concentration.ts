import 'server-only';
import { isIanaTimezone } from '@/lib/timezone';
import {
  pharmacyBusinessDayRange,
  sharedPharmacyDayEnd,
  type PharmacyDayEnd,
} from '../../business-day';
import { sumMinorStrict } from '../../report-csv';
import { RANKED_FIGURE_LIMIT } from '../../visual-chart';
import { previousReportPeriod } from '../../visual-report-period';
import type { readVisualChart } from '../../visual-report-query';

type VisualChart = Awaited<ReturnType<typeof readVisualChart>>;

// The server caller retains the authorized request context. Only the numeric
// projection of the chart's account aggregates is needed here.
export type CreditRanking = Pick<
  Parameters<typeof readVisualChart>[3],
  'chart' | 'allRankedFigures' | 'bucket'
> &
  Omit<VisualChart, 'rows'> & {
    organizationId: string;
    branchId: string;
    currency: string;
    timeZone: string;
    dayEnd: PharmacyDayEnd;
    rows: readonly Pick<VisualChart['rows'][number], 'amount' | 'value' | 'base' | 'excluded'>[];
  };

// Match the ten accounts shown in the default creditCustomer chart. That chart
// alone cannot establish the denominator, even when rankingTruncated is false.
const TOP_ACCOUNTS = 10;

function summarize(report: CreditRanking) {
  const {
    period: { from, to },
    rows,
  } = report;
  if (
    report.chart !== 'creditCustomer' ||
    report.allRankedFigures !== true ||
    report.bucket !== undefined ||
    report.coverage !== null ||
    report.comparisonDates !== undefined ||
    report.more !== false ||
    report.rankingTruncated !== false ||
    report.excludedLines !== 0 ||
    rows.length > RANKED_FIGURE_LIMIT ||
    !report.organizationId.trim() ||
    !report.branchId.trim() ||
    !report.currency.trim() ||
    report.postedCurrencies.some((currency) => currency !== report.currency) ||
    !isIanaTimezone(report.timeZone)
  )
    return null;

  // A partial business day has no matching elapsed-time window in this chart.
  const end = pharmacyBusinessDayRange(from, to, report).to;
  if (!(Date.parse(report.periodAnchor) >= end.getTime())) return null;

  const amounts: number[] = [];
  for (const { amount, value, base, excluded } of rows) {
    // creditCustomer is already ranked by positive Khata CHARGE totals.
    if (
      amount <= 0 ||
      value !== amount ||
      base !== 0 ||
      excluded !== 0 ||
      amount > (amounts.at(-1) ?? Infinity)
    )
      return null;
    amounts.push(amount);
  }
  const total = sumMinorStrict(amounts);
  const top = sumMinorStrict(amounts.slice(0, TOP_ACCOUNTS));
  if (total === null || top === null) return null;
  // With ten or fewer accounts the top group covers the entire cohort.
  // Round once in basis points, keeping the scaled numerator exact.
  const topTenShareBps =
    rows.length <= TOP_ACCOUNTS
      ? null
      : Number((BigInt(top) * BigInt(10_000) + BigInt(total) / BigInt(2)) / BigInt(total));
  return {
    period: { from, to },
    accountCount: rows.length,
    topAccountCount: Math.min(rows.length, TOP_ACCOUNTS),
    topTenShareBps,
  };
}

/**
 * Supply only successful, authorized full rankings from one branch and snapshot.
 * A missing read is null. The cohorts are independent for each business period.
 * This measures where new credit went, without estimating debt or repayment.
 */
export function compareCreditConcentration(
  report: CreditRanking | null,
  prior: CreditRanking | null
) {
  if (!report) return null;
  const expected = previousReportPeriod(report.period);
  const current = summarize(report);
  if (!current) return null;
  const previous =
    prior &&
    prior.organizationId === report.organizationId &&
    prior.branchId === report.branchId &&
    prior.currency === report.currency &&
    prior.timeZone === report.timeZone &&
    prior.period.from === expected.from &&
    prior.period.to === expected.to &&
    !sharedPharmacyDayEnd([report.dayEnd, prior.dayEnd]).mixed
      ? summarize(prior)
      : null;
  const changeBps =
    current.topTenShareBps !== null && previous?.topTenShareBps != null
      ? current.topTenShareBps - previous.topTenShareBps
      : null;
  return { current, previous, changeBps };
}
