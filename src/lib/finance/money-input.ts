import { z } from 'zod';
import { MAX_MONEY } from './money';

// Unit prices, tax and discounts are rounded when deriving the invoice totals.
const MONEY_MAX_MESSAGE = 'Amount must be 9,999,999,999.99 or less';
export const positiveMoney = () => z.number().positive().max(MAX_MONEY, MONEY_MAX_MESSAGE);
export const nonNegativeMoney = () => z.number().nonnegative().max(MAX_MONEY, MONEY_MAX_MESSAGE);

// Direct ledger entries, payments and recurring charges are stored as entered.
// The explicit lower bound also rejects tiny positive values that compare like
// zero in floating-point multiple-of checks.
export const storedMoney = () =>
  positiveMoney()
    .min(0.01, 'Amount must be at least one cent')
    .multipleOf(0.01, 'Amount must be in whole cents');
