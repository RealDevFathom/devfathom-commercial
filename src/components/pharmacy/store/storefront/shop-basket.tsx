import { Minus, Plus, ShoppingBasket, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { StatusPill } from '@/components/ui/status-pill';
import { formatOrderMoney } from '@/lib/pharmacy/customer-order-format';
import type { ShopPack } from '@/lib/pharmacy/store/catalog/listings';

type BasketLine = { item: ShopPack; quantity: number };
type ChangeQuantity = (item: ShopPack, quantity: number) => void;

export function useShopBasket(items: ShopPack[]) {
  // The route keys this tree by shop and branch. Keep estimates local to this visit.
  const [lines, setLines] = useState<BasketLine[]>([]);
  const [lastPage, setLastPage] = useState(items);
  if (items !== lastPage) {
    setLastPage(items);
    // Refresh estimates for packs seen again without losing picks from other pages.
    setLines(
      lines.map((line) => {
        const item = items.find((pack) => pack.packLevelId === line.item.packLevelId);
        return item ? { item, quantity: Math.min(line.quantity, item.availablePacks) } : line;
      })
    );
  }

  function changeQuantity(item: ShopPack, quantity: number) {
    setLines((previous) => {
      const matches = (line: BasketLine) => line.item.packLevelId === item.packLevelId;
      if (quantity <= 0) return previous.filter((line) => !matches(line));
      const next = { item, quantity };
      return previous.some(matches)
        ? previous.map((line) => (matches(line) ? next : line))
        : [...previous, next];
    });
  }

  return { lines, changeQuantity };
}

export function PrescriptionNotice() {
  return (
    <p className="rounded-sm bg-warning/10 p-4 text-warning">
      Marked items require a prescription upload before ordering. A pharmacist must approve it
      before the pharmacy can accept the order.
    </p>
  );
}

export function PackQuantity({
  item,
  quantity,
  onChange,
}: BasketLine & { onChange: ChangeQuantity }) {
  const name = `${item.productName} (${item.packLabel})`;
  if (!quantity) {
    return (
      <Button
        size="touch"
        variant="outline"
        aria-label={`Add to basket · ${name}`}
        disabled={!item.availablePacks}
        onClick={() => onChange(item, 1)}
      >
        <Plus aria-hidden />
        Add to basket
      </Button>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <Button
        size="touch"
        variant="outline"
        className="w-11"
        aria-label={quantity === 1 ? `Remove ${name}` : `Decrease ${name}`}
        onClick={() => onChange(item, quantity - 1)}
      >
        {quantity === 1 ? <Trash2 aria-hidden /> : <Minus aria-hidden />}
      </Button>
      <span className="min-w-6 text-center font-semibold tabular-nums">
        {quantity}
        <span className="sr-only"> in basket</span>
      </span>
      <Button
        size="touch"
        variant="outline"
        className="w-11"
        aria-label={`Increase ${name}`}
        disabled={quantity >= item.availablePacks}
        onClick={() => onChange(item, quantity + 1)}
      >
        <Plus aria-hidden />
      </Button>
    </div>
  );
}

function lineTotal({ item, quantity }: BasketLine) {
  return BigInt(item.unitPriceMinor) * BigInt(quantity);
}

export function ShopBasket({
  lines,
  branch,
  currency,
  onChange,
}: {
  lines: BasketLine[];
  branch: string;
  currency: string;
  onChange: ChangeQuantity;
}) {
  const count = lines.reduce((sum, line) => sum + line.quantity, 0);
  const total = lines.reduce((sum, line) => sum + lineTotal(line), BigInt(0));

  return (
    <Sheet>
      <SheetTrigger render={<Button size="touch" />}>
        <ShoppingBasket aria-hidden />
        <span aria-live="polite" aria-atomic="true">
          Basket ({count})
        </span>
      </SheetTrigger>
      <SheetContent className="gap-0 overflow-y-auto wrap-anywhere data-[side=right]:w-full [&>button]:size-11">
        <SheetHeader className="gap-2 border-b border-border-subtle pr-16">
          <SheetTitle className="text-xl font-semibold">Your basket</SheetTitle>
          <SheetDescription>{branch}</SheetDescription>
        </SheetHeader>
        {lines.length ? (
          <>
            <ul className="divide-y divide-border-subtle px-4">
              {lines.map((line) => (
                <li key={line.item.packLevelId} className="space-y-2 py-4">
                  <h3 className="text-base">{line.item.productName}</h3>
                  <p>
                    {line.item.presentation} · {line.item.packLabel} ·{' '}
                    {formatOrderMoney(line.item.unitPriceMinor, currency)} per pack
                  </p>
                  {line.item.prescriptionNeeded && (
                    <StatusPill status="Prescription needed" tone="warning" />
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <PackQuantity {...line} onChange={onChange} />
                    <strong className="tabular-nums">
                      {formatOrderMoney(lineTotal(line), currency)}
                    </strong>
                  </div>
                  {line.quantity > 1 && (
                    <Button
                      size="touch"
                      variant="ghost"
                      aria-label={`Remove ${line.item.productName} (${line.item.packLabel})`}
                      onClick={() => onChange(line.item, 0)}
                    >
                      <Trash2 aria-hidden /> Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            <div className="space-y-4 border-t border-border-subtle p-4">
              <div
                aria-live="polite"
                aria-atomic="true"
                className="flex flex-wrap justify-between gap-2 text-base font-semibold tabular-nums"
              >
                <span>Estimated subtotal</span>
                <span>{formatOrderMoney(total, currency)}</span>
              </div>
              {lines.some(({ item }) => item.prescriptionNeeded) && <PrescriptionNotice />}
              <p>
                Prices and availability can change. No stock is reserved. Refreshing the page or
                switching branches clears your basket.
              </p>
            </div>
          </>
        ) : (
          <p role="status" className="p-4">
            Your basket is empty. Add a pack to estimate the cost.
          </p>
        )}
        <div className="mt-auto space-y-3 bg-surface-sunken p-4">
          <StatusPill status="Checkout closed" />
          <p>Cash on delivery and cash on collection are unavailable while checkout is closed.</p>
          <SheetClose render={<Button size="touch" className="w-full" />}>
            Continue browsing
          </SheetClose>
        </div>
      </SheetContent>
    </Sheet>
  );
}
