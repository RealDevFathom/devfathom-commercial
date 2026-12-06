import { TRPCError } from '@trpc/server';
import type { FiscalExceptionInput } from '@/lib/pharmacy/accounts/fiscal-exceptions';
import { pharmacyCalendarDayOffset } from '@/lib/pharmacy/business-day';

export type FiscalExceptionQuery = Record<string, string | string[] | undefined>;

const allowedKeys = new Set(['branchId', 'from', 'to', 'page', 'pageSize']);

/** Reject unknown URL keys explicitly; Zod's strict object check skips __proto__. */
export function fiscalExceptionQuery(query: FiscalExceptionQuery) {
  if (Object.keys(query).some((key) => !allowedKeys.has(key))) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Unsupported fiscal evidence query field.',
    });
  }
  // Preserve duplicate and malformed values for rejection by the reader schema. Missing dates
  // stay missing here: the default window needs the organisation's zone (fiscalExceptionDefaults).
  const number = (value: string | string[] | undefined) =>
    value === undefined
      ? undefined
      : typeof value === 'string' && /^(0|[1-9]\d{0,5})$/.test(value)
        ? Number(value)
        : NaN;
  return {
    ...query,
    branchId: query.branchId ?? '',
    from: query.from,
    to: query.to,
    page: number(query.page),
    pageSize: number(query.pageSize),
  };
}

/**
 * The default creation window on the organisation's clock: the last seven of its days, today
 * included (the end date, tomorrow, is not included). Typed dates are kept as typed.
 */
export function fiscalExceptionDefaults<T extends Record<string, unknown>>(
  input: T,
  timeZone: string | null | undefined,
  now = new Date()
) {
  return {
    ...input,
    from: input.from ?? pharmacyCalendarDayOffset(timeZone, -6, now),
    to: input.to ?? pharmacyCalendarDayOffset(timeZone, 1, now),
  };
}

// Shift a calendar label, not a report instant. The reader applies the branch clock
// (including its day-end history) after it receives the next day's exclusive label.
function shiftCalendarLabel(value: unknown, days: 1 | -1) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return;
  date.setUTCDate(date.getUTCDate() + days);
  const shifted = date.toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(shifted) ? shifted : undefined;
}

export function fiscalExceptionPageQuery(query: FiscalExceptionQuery) {
  const input = fiscalExceptionQuery(query);
  return {
    ...input,
    to: input.to === undefined ? undefined : (shiftCalendarLabel(input.to, 1) ?? ''),
  };
}

export function fiscalExceptionLastDay(exclusiveEnd: string) {
  return shiftCalendarLabel(exclusiveEnd, -1) ?? exclusiveEnd;
}

export const FISCAL_BRANCH_ERROR = 'Choose one of your branches.';

export function fiscalExceptionHref(input: FiscalExceptionInput, csv = false) {
  const query = new URLSearchParams({
    branchId: input.branchId,
    from: input.from,
    to: csv ? input.to : fiscalExceptionLastDay(input.to),
  });
  if (input.page !== undefined) query.set('page', String(input.page));
  if (input.pageSize !== undefined) query.set('pageSize', String(input.pageSize));
  return `/pharmacy/accounts/fiscal-exceptions${csv ? '/csv' : ''}?${query}`;
}

export function fiscalExceptionError(error: unknown) {
  if (
    error instanceof TRPCError &&
    error.code === 'FORBIDDEN' &&
    error.message === 'Branch is outside your active report scope.'
  )
    return FISCAL_BRANCH_ERROR;
  return error instanceof TRPCError && ['FORBIDDEN', 'UNAUTHORIZED'].includes(error.code)
    ? 'Access denied. An active pharmacy workspace, ADMIN role, Reports module, both operational and financial report capabilities, and an active branch in this organization are required.'
    : error instanceof TRPCError && error.code === 'BAD_REQUEST'
      ? 'Choose a branch and enter real calendar dates. The window must be 1–92 days including the end date, page size is 1–100, and pages are limited to 20.'
      : 'Fiscal evidence could not be loaded. Try again; contact support if the problem continues.';
}
