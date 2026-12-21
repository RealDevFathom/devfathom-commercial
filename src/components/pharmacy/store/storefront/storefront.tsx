import 'server-only';

import { buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import type { PharmacyShop } from '@/generated/prisma/client';
import { formatOrderMoney } from '@/lib/pharmacy/customer-order-format';
import type { listStorefrontCatalog } from '@/lib/pharmacy/customer-ordering';

type Pack = Awaited<ReturnType<typeof listStorefrontCatalog>>[number];
type Listing = Pick<
  Pack,
  'medicineId' | 'packLevelId' | 'productName' | 'presentation' | 'packLabel'
> & {
  readonly [Key in 'unitsPerPack' | 'unitPriceMinor' | 'availablePacks']: Pack[Key] | null;
};

// Keep the authenticated read scope with the result, even across a shop change.
type Catalogue =
  | { state: 'loading' | 'error' }
  | { state: 'ready'; organizationId: string; items: readonly Listing[]; currency: string | null };

type StorefrontProps = {
  shop: Pick<PharmacyShop, 'organizationId' | 'enabled'> | null;
  organizationId: string;
  catalogue: Catalogue;
};

// Only for results from the authenticated branch catalogue. Host resolution and
// authorization must happen before a future caller reads any catalogue data.
export function Storefront({ shop, organizationId, catalogue }: StorefrontProps) {
  if (
    !organizationId ||
    shop?.enabled !== true ||
    shop.organizationId !== organizationId ||
    (catalogue.state === 'ready' && catalogue.organizationId !== organizationId)
  ) {
    return (
      <SectionCard>
        <p role="status">This shop is unavailable.</p>
      </SectionCard>
    );
  }

  return (
    <div className="space-y-4 px-4 py-6 text-sm text-text-body wrap-anywhere">
      <PageHeader variant="compact" eyebrow="My pharmacy" heading="Medicine catalogue" />
      <SectionCard title="Cash on delivery" actions={<StatusPill status="Checkout closed" />}>
        <p>
          Browsing does not reserve stock. The pharmacy checks prices and availability before
          accepting an order.
        </p>
        <p className="mt-3">
          You cannot order prescription or controlled medicines here. For a separate prescription
          review, sign in to My pharmacy.
        </p>
        <a
          href="/my-pharmacy"
          className={buttonVariants({ variant: 'outline', className: 'mt-4 min-h-11' })}
        >
          Open My pharmacy
        </a>
      </SectionCard>
      {catalogue.state === 'ready' && catalogue.items.length > 0 ? (
        <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {catalogue.items.map((item) => (
            <li key={item.medicineId + ':' + item.packLevelId} className="min-w-0">
              <SectionCard className="h-full" title={item.productName}>
                <p>
                  {item.presentation} · {item.packLabel}
                </p>
                <dl className="mt-4 space-y-2 border-t border-border-subtle pt-4 tabular-nums">
                  <div className="flex flex-wrap justify-between gap-2">
                    <dt>Price per pack</dt>
                    <dd className="font-semibold text-text-strong">
                      {item.unitPriceMinor != null && catalogue.currency?.trim()
                        ? formatOrderMoney(item.unitPriceMinor, catalogue.currency)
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
              </SectionCard>
            </li>
          ))}
        </ul>
      ) : (
        <SectionCard>
          <p role={catalogue.state === 'error' ? 'alert' : 'status'}>
            {catalogue.state === 'loading'
              ? 'Loading medicines…'
              : catalogue.state === 'error'
                ? 'The catalogue could not load. Try again later.'
                : 'No medicines are listed right now. Check back later.'}
          </p>
        </SectionCard>
      )}
    </div>
  );
}
