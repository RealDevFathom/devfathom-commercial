import type { Prisma } from '@/generated/prisma/client';

export function formatPlatformMoney(amount: Prisma.Decimal | number, currency: string) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    currencyDisplay: 'code',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount.toFixed(2) as `${number}`);
}

export function PlatformMoneyTotals({
  totals,
  emptyLabel,
}: {
  totals: { currency: string; amount: Prisma.Decimal }[];
  emptyLabel: string;
}) {
  return totals.length ? (
    totals.map(({ currency, amount }) => (
      <span key={currency} className="block wrap-anywhere tabular-nums">
        {formatPlatformMoney(amount, currency)}
      </span>
    ))
  ) : (
    <span className="block text-lg">{emptyLabel}</span>
  );
}
