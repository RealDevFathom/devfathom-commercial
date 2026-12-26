import { ArrowRight, Minus, Plus, ShoppingBasket, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';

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

import type { ShopScope } from './shop-account';
import { ShopCheckout } from './shop-checkout';

export type BasketLine = { item: ShopPack; quantity: number };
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

  // A late response must not discard edits made after closing the drawer.
  const clearBasket = () => setLines((current) => (current === lines ? [] : current));
  return { lines, changeQuantity, clearBasket };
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
        disabled={quantity >= Math.min(99, item.availablePacks)}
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
  scope,
  onPlaced,
  branch,
  currency,
  onChange,
}: {
  lines: BasketLine[];
  scope: ShopScope | null;
  onPlaced: () => void;
  branch: string;
  currency: string;
  onChange: ChangeQuantity;
}) {
  const [checkingOut, setCheckingOut] = useState(false);
  // Reuse the proposal key even if a response is lost and the shopper reopens checkout.
  const requestKey = useRef<string | null>(null);
  const count = lines.reduce((sum, line) => sum + line.quantity, 0);
  const total = lines.reduce((sum, line) => sum + lineTotal(line), BigInt(0));

  return (
    <Sheet
      onOpenChange={(open) => {
        if (open) setCheckingOut(false);
      }}
    >
      <SheetTrigger render={<Button size="touch" />}>
        <ShoppingBasket aria-hidden />
        <span aria-live="polite" aria-atomic="true">
          Basket ({count})
        </span>
      </SheetTrigger>
      <SheetContent className="gap-0 overflow-y-auto wrap-anywhere data-[side=right]:w-full [&>button]:size-11">
        <SheetHeader className="gap-2 border-b border-border-subtle pr-16">
          <SheetTitle className="text-xl font-semibold">
            {checkingOut ? 'Checkout' : 'Your basket'}
          </SheetTitle>
          <SheetDescription>{branch}</SheetDescription>
        </SheetHeader>
        {checkingOut && scope ? (
          <ShopCheckout
            scope={scope}
            currency={currency}
            lines={lines}
            total={total}
            getRequestKey={() => (requestKey.current ??= crypto.randomUUID())}
            onPlaced={(key) => {
              if (key === requestKey.current) {
                requestKey.current = null;
                onPlaced();
              }
            }}
            onBack={() => setCheckingOut(false)}
          />
        ) : (
          <>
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
              {!scope ? (
                <p>Checkout is unavailable in owner preview.</p>
              ) : lines.length > 20 ? (
                <p role="alert" className="text-warning">
                  Choose up to 20 different packs per order. Remove a pack to continue.
                </p>
              ) : (
                count > 0 && (
                  <Button size="touch" className="w-full" onClick={() => setCheckingOut(true)}>
                    Checkout <ArrowRight aria-hidden />
                  </Button>
                )
              )}
              <SheetClose render={<Button size="touch" variant="outline" className="w-full" />}>
                Continue browsing
              </SheetClose>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
