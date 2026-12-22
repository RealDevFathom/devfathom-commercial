'use client';

import { useId, type ReactNode, type Ref } from 'react';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { StatusPill } from '@/components/ui/status-pill';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import {
  counterUnitNoun,
  firstSellableSaleUnit,
  onHandInSaleUnitLabel,
  plural,
  saleUnitLabel,
  type SaleLinePreview,
  type SaleUnitKind,
  type SaleUnitOption,
} from '@/lib/pharmacy/counter-pricing';

export type CounterUnitToggleProps = {
  options: readonly SaleUnitOption[];
  dosageForm?: string | null;
  priceFor?: (option: SaleUnitOption) => number | null;
  /** Safe stock available in the selected branch, supplied by the catalog row. */
  onHandUnits: number;
  selected: SaleUnitKind | null;
  quantity: string;
  preview: SaleLinePreview | null;
  /** Unmet base units across the branch, independent of the chosen size or sticker. */
  branchShortfallUnits?: number;
  /** Keep stock feedback when the quoted batch cannot price the entire selection. */
  deferPrice?: boolean;
  disabled?: boolean;
  /** Compact inline next-line composition, with the same pricing and keyboard controls. */
  inline?: boolean;
  onSelect: (kind: SaleUnitKind) => void;
  onQuantityChange: (quantity: string) => void;
  quantityRef?: Ref<HTMLInputElement>;
  onSubmit?: () => void;
  /** Rendered beside each unit so the operator sees the chord, not a tooltip. */
  chordFor?: (kind: SaleUnitKind) => string | null;
  /** Why there is no sale unit, in shop words (out of stock, pack setup to fix). */
  emptyMessage?: ReactNode;
};

/** The chosen size can run short before the branch runs out of the medicine. */
export function counterShortage(
  preview: SaleLinePreview,
  branchShortfallUnits = preview.shortfallUnits,
  dosageForm?: string | null
) {
  const stock = `Only ${onHandInSaleUnitLabel(preview)} on hand.`;
  if (branchShortfallUnits === 0) {
    return {
      label: 'Not enough for this selection',
      message: `${stock} Reduce the quantity or check another batch or size.`,
    };
  }
  if (branchShortfallUnits === preview.shortfallUnits) {
    return {
      label: `Short by ${preview.shortfallUnits} ${plural('unit', preview.shortfallUnits)}`,
      message: `${stock} Reduce the quantity or record the shortage.`,
    };
  }

  const { option, quantity, availableUnits, canonicalUnits } = preview;
  const missing = quantity - Math.floor(availableUnits / option.canonicalUnitsPerSaleUnit);
  const size = option.levelLabel.trim().toLowerCase() || 'unit';
  const noun = plural(counterUnitNoun(dosageForm), canonicalUnits);
  const branchUnits = canonicalUnits - branchShortfallUnits;
  return {
    label: `Short by ${missing} ${plural(size, missing)}`,
    message: `${stock} ${canonicalUnits} ${noun} requested, ${branchUnits} available across the branch.`,
  };
}

const KIND_LABEL: Record<SaleUnitKind, string> = {
  PACK: 'Pack',
  STRIP: 'Strip',
  UNIT: 'Unit',
};

/**
 * POS-03 — the pack/strip/unit toggle with an exact quantity and price preview.
 *
 * A real radio group, not a set of buttons: arrow keys move between units, the
 * selected unit is announced, and the whole control is reachable without a
 * pointer (POS-01). The console additionally binds F3/F4/F5 straight to
 * `onSelect`, so a cashier never has to tab here at all.
 *
 * The console derives stock and price with previewSaleLine. Only Cart can
 * confirm a total when the line may draw from differently priced batches.
 */
export function CounterUnitToggle({
  options,
  dosageForm = null,
  priceFor,
  onHandUnits,
  selected,
  quantity,
  preview,
  branchShortfallUnits,
  deferPrice = false,
  disabled = false,
  inline = false,
  onSelect,
  onQuantityChange,
  quantityRef,
  onSubmit,
  chordFor,
  emptyMessage,
}: CounterUnitToggleProps) {
  const quantityId = useId();
  const shortage =
    preview && !preview.sufficient
      ? counterShortage(preview, branchShortfallUnits, dosageForm)
      : null;
  const containingPack = [...options]
    .filter((option) => option.canonicalUnitsPerSaleUnit > 1)
    .sort((a, b) => a.canonicalUnitsPerSaleUnit - b.canonicalUnitsPerSaleUnit)[0];
  const parsedQuantity = Number(quantity);
  const validQuantity =
    /^\d+$/.test(quantity) && Number.isSafeInteger(parsedQuantity) && parsedQuantity > 0;
  const quantityMessage = validQuantity
    ? null
    : !quantity || parsedQuantity === 0
      ? 'Enter a quantity'
      : 'Enter a whole number';

  if (options.length === 0) {
    return (
      <p className="text-sm text-text-muted" role="status">
        {emptyMessage ??
          (onHandUnits === 0
            ? 'Out of stock at this branch. Capture as unfulfilled demand or receive stock before selling.'
            : 'No sale unit is available for this medicine. Its pack hierarchy does not match the received lot, so no price can be derived.')}
      </p>
    );
  }

  return (
    <div className={inline ? 'flex flex-wrap items-end gap-x-3 gap-y-2' : 'space-y-2'}>
      <div className="space-y-1">
        {inline ? <span className="sr-only">Sale unit</span> : null}
        <div
          role="radiogroup"
          aria-label="Sale unit"
          aria-disabled={disabled || undefined}
          className="flex flex-wrap gap-2"
        >
          {options.map((option) => {
            const active = option.kind === selected;
            const chord = chordFor?.(option.kind) ?? null;
            const price = priceFor?.(option) ?? null;
            return (
              <button
                key={`${option.kind}:${option.packLevelId}`}
                type="button"
                role="radio"
                aria-checked={active}
                // Only the selected unit is in the tab order; arrow keys move
                // within the group. This is the standard radio-group pattern and
                // keeps one Tab stop per control on a keyboard-only counter.
                tabIndex={
                  active || (selected === null && option === firstSellableSaleUnit(options))
                    ? 0
                    : -1
                }
                disabled={disabled || Boolean(option.notSellableReason)}
                aria-describedby={
                  option.notSellableReason ? `${quantityId}-${option.kind}-reason` : undefined
                }
                onClick={() => onSelect(option.kind)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
                  event.preventDefault();
                  const index = options.findIndex((entry) => entry.kind === option.kind);
                  const step = event.key === 'ArrowRight' ? 1 : options.length - 1;
                  // Arrow keys skip a unit that cannot be sold.
                  let nextIndex = (index + step) % options.length;
                  for (
                    let tried = 0;
                    options[nextIndex]!.notSellableReason && tried < options.length;
                    tried++
                  )
                    nextIndex = (nextIndex + step) % options.length;
                  if (options[nextIndex]!.notSellableReason) return;
                  onSelect(options[nextIndex]!.kind);
                  event.currentTarget.parentElement
                    ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                    [nextIndex]?.focus();
                }}
                className={`flex min-h-11 min-w-0 rounded-md border px-2 py-1 text-left focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 ${
                  // DEV-977: inline (the counter's next line), the unit and its price share a line.
                  inline ? 'items-center gap-2 px-3' : 'flex-col items-start gap-0.5'
                } ${
                  active
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border-subtle bg-surface-card text-text-strong hover:bg-surface-sunken'
                }`}
              >
                <span className="text-sm font-semibold">
                  {priceFor ? saleUnitLabel(option, dosageForm) : KIND_LABEL[option.kind]}
                  {!priceFor && option.levelLabel && option.levelLabel !== option.kind ? (
                    <span className="ml-1 font-normal opacity-80">({option.levelLabel})</span>
                  ) : null}
                </span>
                <span
                  className={`font-mono text-xs tracking-wide ${active ? 'text-primary-foreground' : 'text-text-muted'}`}
                >
                  {priceFor
                    ? price === null
                      ? preview && !option.notSellableReason
                        ? 'Price in Cart'
                        : 'Price unavailable'
                      : `PKR ${formatMinor(price)}`
                    : `${option.canonicalUnitsPerSaleUnit} units`}
                  {chord ? ` · ${chord}` : ''}
                </span>
                {option.notSellableReason ? (
                  <span
                    id={`${quantityId}-${option.kind}-reason`}
                    className="max-w-56 text-xs text-text-muted"
                  >
                    {option.notSellableReason}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor={quantityId} className={inline ? 'sr-only' : undefined}>
          Quantity
        </Label>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Decrease quantity"
            disabled={disabled || !validQuantity || parsedQuantity <= 1}
            onClick={() => onQuantityChange(String(Math.max(1, parsedQuantity - 1)))}
            className="inline-flex size-11 items-center justify-center rounded-md border border-border-subtle bg-surface-card text-sm text-text-strong focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
          >
            −
          </button>
          <Input
            id={quantityId}
            ref={quantityRef}
            data-counter-quantity=""
            type="text"
            pattern="[0-9]*"
            inputMode="numeric"
            value={quantity}
            disabled={disabled}
            aria-describedby={
              quantityMessage
                ? `${quantityId}-message`
                : preview
                  ? `${quantityId}-preview`
                  : undefined
            }
            aria-invalid={
              (quantity !== '' && !validQuantity) || (preview ? !preview.sufficient : undefined)
            }
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => onQuantityChange(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key !== 'Enter' ||
                event.nativeEvent.isComposing ||
                event.shiftKey ||
                event.ctrlKey ||
                event.altKey ||
                event.metaKey ||
                !onSubmit
              )
                return;
              event.preventDefault();
              onSubmit();
            }}
            className="h-11 w-16 text-center tabular-nums"
          />
          <button
            type="button"
            aria-label="Increase quantity"
            disabled={disabled}
            onClick={() => onQuantityChange(String(validQuantity ? parsedQuantity + 1 : 1))}
            className="inline-flex size-11 items-center justify-center rounded-md border border-border-subtle bg-surface-card text-sm text-text-strong focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
          >
            +
          </button>
        </div>
        {quantityMessage ? (
          <p id={`${quantityId}-message`} className="text-sm text-text-muted">
            {quantityMessage}
          </p>
        ) : null}
      </div>

      {options.length === 1 && options[0]?.canonicalUnitsPerSaleUnit === 1 ? (
        <p className="text-xs text-text-muted">
          Already sold as one {counterUnitNoun(dosageForm)}; no separate loose option.
        </p>
      ) : null}
      {selected === 'UNIT' && containingPack ? (
        <p className="text-xs text-text-muted">
          1 {counterUnitNoun(dosageForm)} = 1/{containingPack.canonicalUnitsPerSaleUnit} of{' '}
          {containingPack.levelLabel.toLowerCase()}
        </p>
      ) : null}
      {preview ? (
        <dl
          id={`${quantityId}-preview`}
          aria-live="polite"
          className={
            inline
              ? 'flex min-w-0 flex-wrap gap-x-4 gap-y-2 text-xs'
              : 'grid grid-cols-2 gap-x-3 gap-y-1 text-xs sm:grid-cols-4'
          }
        >
          <div>
            <dt className="font-mono text-xs tracking-wide text-text-muted uppercase">Units</dt>
            <dd className="font-mono tabular-nums text-text-strong">{preview.canonicalUnits}</dd>
          </div>
          {!deferPrice ? (
            <>
              <div>
                <dt className="font-mono text-xs tracking-wide text-text-muted uppercase">
                  Unit price
                </dt>
                <dd className="font-mono tabular-nums text-text-strong">
                  {formatMinor(preview.unitPriceMinor)}
                </dd>
              </div>
              <div className={inline ? 'sr-only' : undefined}>
                <dt className="font-mono text-xs tracking-wide text-text-muted uppercase">
                  Pro-rata ceiling
                </dt>
                <dd className="font-mono tabular-nums text-text-muted">
                  {formatMinor(preview.proRataCeilingMinor)}
                </dd>
              </div>
            </>
          ) : null}
          <div>
            <dt className="font-mono text-xs tracking-wide text-text-muted uppercase">
              Line total
            </dt>
            <dd className="font-mono tabular-nums text-text-strong">
              {deferPrice ? 'Check in Cart' : formatMinor(preview.grossMinor)}
            </dd>
          </div>
          {/* DEV-930: every group in a description list is a term and its description. */}
          <div className={inline ? 'basis-full' : 'col-span-2 sm:col-span-4'}>
            <dt className="sr-only">Stock</dt>
            <dd>
              {shortage ? (
                <span role="alert" className="flex flex-wrap items-center gap-2">
                  <StatusPill status="short" tone="warning" label={shortage.label} />
                  <span className="text-sm text-text-body">{shortage.message}</span>
                </span>
              ) : (
                <StatusPill
                  status="in-stock"
                  tone="success"
                  label={`Covered · ${preview.availableUnits} units on hand`}
                />
              )}
            </dd>
          </div>
        </dl>
      ) : null}
    </div>
  );
}
