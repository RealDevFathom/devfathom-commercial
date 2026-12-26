import { sumMoney } from './money';
import { sumByCurrency, type CurrencyAmount } from './currency';

type ClientInvoice = {
  status: string;
  currency: string;
  total: number | string | { toString(): string };
  payments?: { amount: number | string | { toString(): string } }[];
};

export function clientInvoiceTotals(invoices: ClientInvoice[]): {
  revenue: CurrencyAmount[];
  outstanding: CurrencyAmount[];
} {
  const revenue: CurrencyAmount[] = [];
  const outstanding: CurrencyAmount[] = [];

  for (const invoice of invoices) {
    const { currency, status } = invoice;
    const total = Number(invoice.total);
    // Historical PAID invoices may predate individual payment records.
    if (status === 'PAID') revenue.push({ currency, amount: total });
    if (status !== 'SENT' && status !== 'OVERDUE') continue;
    const paid = sumMoney((invoice.payments ?? []).map((payment) => Number(payment.amount)));
    if (paid > 0) revenue.push({ currency, amount: paid });
    if (total > paid) outstanding.push({ currency, amount: sumMoney([total, -paid]) });
  }

  return {
    revenue: sumByCurrency(revenue),
    outstanding: sumByCurrency(outstanding),
  };
}
