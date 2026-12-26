import { ArrowLeft, CheckCircle2, Store, Truck } from 'lucide-react';
import Image from 'next/image';
import { useEffect, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SheetClose } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { formatOrderMoney } from '@/lib/pharmacy/customer-order-format';

import {
  focusStep,
  OrderSummary,
  postShop,
  ShopAccount,
  ShopError,
  type ShopOrder,
  type ShopScope,
} from './shop-account';
import type { BasketLine } from './shop-basket';

type Props = {
  scope: ShopScope;
  currency: string;
  lines: BasketLine[];
  total: bigint;
  getRequestKey: () => string;
  onPlaced: (key: string) => void;
  onBack: () => void;
};

const imageTypes = ['image/jpeg', 'image/png', 'image/webp'];

function imageError(file: File | null) {
  if (!file || !file.size || !imageTypes.includes(file.type))
    return 'Choose a JPEG, PNG or WebP photo of your prescription.';
  if (file.size > 5 * 1024 * 1024) return 'Choose a smaller photo, up to 5 MiB.';
  return '';
}

function packDescription(item: BasketLine['item']) {
  return `${item.presentation} · ${item.packLabel} · ${item.unitsPerPack} ${item.unitsPerPack === 1 ? 'unit' : 'units'} per pack`;
}

function Prescription({ lines }: { lines: BasketLine[] }) {
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview]
  );

  return (
    <div className="space-y-2 border-t border-border-subtle pt-4">
      <Label htmlFor="shop-photo">Prescription photo</Label>
      <p id="shop-photo-help">
        Include all marked medicines in one clear photo. Use a single-frame JPEG, PNG or WebP up to
        5 MiB and 25 megapixels.
      </p>
      <ul className="list-disc pl-5 font-medium">
        {lines.map(({ item }) => (
          <li key={item.packLevelId}>
            {item.productName} · {packDescription(item)}
          </li>
        ))}
      </ul>
      <Input
        id="shop-photo"
        type="file"
        name="prescription"
        className="h-11 cursor-pointer rounded-control! py-2"
        accept={imageTypes.join(',')}
        required
        aria-invalid={!!error}
        aria-describedby={error ? 'shop-photo-error' : 'shop-photo-help'}
        onChange={(event) => {
          const input = event.currentTarget;
          const file = input.files?.[0] ?? null;
          const message = imageError(file);
          input.setCustomValidity(message);
          setError(message);
          setPreview(!message && file && URL.createObjectURL ? URL.createObjectURL(file) : '');
        }}
      />
      {error && (
        <p role="alert" id="shop-photo-error" className="text-destructive">
          {error}
        </p>
      )}
      {preview && (
        <>
          <Image
            src={preview}
            alt="Your selected prescription"
            unoptimized
            width={320}
            height={200}
            className="h-48 w-full bg-surface-sunken object-contain"
          />
          <p role="status" className="text-text-muted">
            Ready to upload with your order. Choose another photo to replace it.
          </p>
        </>
      )}
    </div>
  );
}

function Fulfillment() {
  const [deliver, setDeliver] = useState(false);
  return (
    <>
      <fieldset className="min-w-0 space-y-2">
        <legend className="mb-2 text-base font-semibold">How will you receive your order?</legend>
        {(['COLLECT', 'DELIVER'] as const).map((method) => {
          const pickup = method === 'COLLECT';
          const Icon = pickup ? Store : Truck;
          return (
            <Label
              key={method}
              className="min-h-11 cursor-pointer gap-3 rounded-control border border-input p-3 leading-normal hover:bg-muted has-checked:border-primary has-checked:bg-surface-sunken has-focus-visible:ring-2 has-focus-visible:ring-ring"
            >
              <input
                type="radio"
                name="fulfillment"
                value={method}
                className="size-4 shrink-0 accent-primary"
                checked={pickup ? !deliver : deliver}
                onChange={() => setDeliver(!pickup)}
              />
              <span className="flex-1">
                <strong className="block">{pickup ? 'Pickup' : 'Delivery'}</strong>
                {pickup ? 'Cash on collection' : 'Cash on delivery'}
              </span>
              <Icon className="size-5" aria-hidden />
            </Label>
          );
        })}
      </fieldset>
      <fieldset disabled={!deliver} hidden={!deliver} className="min-w-0 space-y-3">
        <legend className="sr-only">Delivery details</legend>
        <div className="space-y-2">
          <Label htmlFor="shop-address">Delivery address</Label>
          <Input
            className="h-11 rounded-control!"
            id="shop-address"
            name="addressLine"
            autoComplete="address-line1"
            required
            pattern=".*\S.*"
            maxLength={200}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="shop-city">City</Label>
          <Input
            className="h-11 rounded-control!"
            id="shop-city"
            name="city"
            autoComplete="address-level2"
            required
            pattern=".*\S.*"
            maxLength={80}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="shop-directions">Delivery instructions (optional)</Label>
          <Textarea
            className="rounded-control!"
            id="shop-directions"
            name="deliveryInstructions"
            maxLength={300}
          />
        </div>
      </fieldset>
    </>
  );
}

export function ShopCheckout({
  scope,
  currency,
  lines,
  getRequestKey,
  total,
  onPlaced,
  onBack,
}: Props) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [placed, setPlaced] = useState<ShopOrder | null>(null);
  const rx = lines.filter(({ item }) => item.prescriptionNeeded);

  async function submit(event: FormEvent<HTMLFormElement>, expire: () => void) {
    event.preventDefault();
    if (pending || placed || !lines.length) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const fulfillment = fields.get('fulfillment');
    const file = form.querySelector<HTMLInputElement>('[name="prescription"]')?.files?.[0];
    const problem = rx.length ? imageError(file ?? null) : '';
    if (problem) {
      setError(problem);
      return;
    }
    const body = new FormData();
    if (rx.length && file) body.set('prescription', file);
    setError('');
    setPending(true);
    try {
      const clientRequestKey = getRequestKey();
      body.set(
        'order',
        JSON.stringify({
          ...scope,
          clientRequestKey,
          fulfillment,
          ...(fulfillment === 'DELIVER' && {
            addressLine: String(fields.get('addressLine')).trim(),
            city: String(fields.get('city')).trim(),
            deliveryInstructions:
              String(fields.get('deliveryInstructions')).replace(/\s+/g, ' ').trim() || undefined,
          }),
          lines: lines.map(({ item, quantity }) => ({
            packLevelId: item.packLevelId,
            quantity,
            unitsPerPack: item.unitsPerPack,
            unitPriceMinor: item.unitPriceMinor,
          })),
        })
      );
      const params = new URLSearchParams({ shopKey: scope.shopKey, branchId: scope.branchId });
      const { order } = await postShop('checkout?' + params, body);
      if (!order?.id || !Number.isSafeInteger(order.totalMinor)) throw new Error();
      setPlaced(order);
      onPlaced(clientRequestKey);
    } catch (cause) {
      if (cause instanceof ShopError && cause.status === 401) expire();
      else
        setError(
          (cause instanceof ShopError && cause.message) ||
            'Could not confirm your order. Retry with the same details or check My orders before starting again.'
        );
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-4 p-4">
      {!placed && (
        <Button size="touch" variant="outline" disabled={pending} onClick={onBack}>
          <ArrowLeft aria-hidden />
          Back to basket
        </Button>
      )}
      <ShopAccount scope={scope} busy={pending} onSignedOut={onBack}>
        {(_, _refresh, expire) => (
          <>
            <h3
              key={placed ? 'submitted' : 'review'}
              ref={focusStep}
              tabIndex={-1}
              className="flex items-center gap-2 text-lg font-semibold tracking-tight"
            >
              {placed ? (
                <>
                  <CheckCircle2 aria-hidden className="size-5 text-success" />
                  Order submitted
                </>
              ) : (
                'Review your order'
              )}
            </h3>
            {placed ? (
              <>
                <OrderSummary order={placed} currency={currency} />
                <p role="status">Check My orders at this branch for updates.</p>
                <SheetClose render={<Button size="touch" className="w-full" />}>
                  Continue browsing
                </SheetClose>
              </>
            ) : (
              <form onSubmit={(event) => submit(event, expire)}>
                <fieldset className="min-w-0 space-y-4" disabled={pending}>
                  <legend className="sr-only">Order details</legend>
                  <Fulfillment />
                  {rx.length > 0 && <Prescription lines={rx} />}
                  <div className="space-y-3 rounded-md bg-surface-sunken p-4 tabular-nums">
                    <h4 className="font-semibold">Order summary</h4>
                    <ul className="space-y-2">
                      {lines.map(({ item, quantity }) => (
                        <li className="flex flex-wrap justify-between gap-2" key={item.packLevelId}>
                          <span className="min-w-0 flex-1 basis-36">
                            {quantity} × {item.productName}
                            <span className="block text-text-muted">{packDescription(item)}</span>
                          </span>
                          <span>
                            {formatOrderMoney(
                              BigInt(item.unitPriceMinor) * BigInt(quantity),
                              currency
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <div className="flex flex-wrap justify-between gap-2 border-t border-border-default pt-3 text-base font-semibold">
                      <span>Total</span>
                      <span>{formatOrderMoney(total, currency)}</span>
                    </div>
                  </div>
                  <p>
                    The pharmacy checks prices and availability. Stock is reserved only when staff
                    accept your order.
                  </p>
                  {error && (
                    <p role="alert" className="text-destructive">
                      {error}
                    </p>
                  )}
                  <Button type="submit" size="touch" className="w-full" disabled={pending}>
                    {pending ? 'Submitting order…' : 'Place order'}
                  </Button>
                </fieldset>
              </form>
            )}
          </>
        )}
      </ShopAccount>
    </div>
  );
}
