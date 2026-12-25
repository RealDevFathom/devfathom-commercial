import { formatOrderMoney } from '@/lib/pharmacy/customer-order-format';

export function PackFacts({
  item,
  currency,
  estimated = false,
}: {
  item: {
    unitPriceMinor: number | null;
    unitsPerPack: number | null;
    availablePacks: number | null;
  };
  currency: string | null;
  estimated?: boolean;
}) {
  return (
    <dl className="mt-4 space-y-2 border-t border-border-subtle pt-4 tabular-nums">
      <div className="flex flex-wrap justify-between gap-2">
        <dt>{estimated ? 'Estimated price per pack' : 'Price per pack'}</dt>
        <dd className="font-semibold text-text-strong">
          {item.unitPriceMinor != null && currency?.trim()
            ? formatOrderMoney(item.unitPriceMinor, currency)
            : 'Unknown'}
        </dd>
      </div>
      <div className="flex flex-wrap justify-between gap-2">
        <dt>Units per pack</dt>
        <dd>{item.unitsPerPack ?? 'Unknown'}</dd>
      </div>
      <div className="flex flex-wrap justify-between gap-2">
        <dt>Packs available</dt>
        <dd>{item.availablePacks ?? 'Unknown'}</dd>
      </div>
    </dl>
  );
}
