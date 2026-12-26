'use client';

import { ArrowLeft, ArrowRight, ChevronRight, MapPin, Search, SearchX, X } from 'lucide-react';
import Form from 'next/form';
import Link from 'next/link';

import { Button, buttonVariants } from '@/components/ui/button';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { StatusPill } from '@/components/ui/status-pill';
import { formatOrderMoney } from '@/lib/pharmacy/customer-order-format';
import type { ShopPack } from '@/lib/pharmacy/store/catalog/listings';
import { cn } from '@/lib/utils';

import { MyOrders } from './shop-account';
import { PackFacts } from './pack-facts';
import { PackQuantity, PrescriptionNotice, ShopBasket, useShopBasket } from './shop-basket';

export type ShopCatalogueProps = {
  name: string;
  currency: string;
  basePath: string;
  branches: { id: string; name: string }[];
  branchId: string;
  families: { value: string; label: string }[];
  search: string;
  family: string;
  pack: string;
  page: number;
  items: ShopPack[];
  hasMore: boolean;
  preview: boolean;
  revision: number;
};

const navigation = buttonVariants({ size: 'touch', variant: 'outline' });

function ShopFilters({
  basePath,
  branches,
  branchId,
  families,
  search,
  family,
}: ShopCatalogueProps) {
  return (
    <SectionCard className="p-4">
      <Form
        action={basePath}
        prefetch={false}
        role="search"
        autoComplete="off"
        className="grid grid-cols-2 items-end gap-3 md:grid-cols-[1fr_1fr_2fr]"
      >
        <div className="min-w-0">
          <Label htmlFor="shop-branch" className="mb-2">
            Branch
          </Label>
          <SelectField
            id="shop-branch"
            name="branch"
            defaultValue={branchId}
            className="min-h-11 w-full rounded-control! border border-input bg-surface-card px-3"
            wrapLabels
            onChange={(event) => event.currentTarget.form?.requestSubmit()}
          >
            {branches.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </SelectField>
        </div>
        <div className="min-w-0">
          <Label htmlFor="shop-family" className="mb-2">
            Category
          </Label>
          <SelectField
            id="shop-family"
            name="family"
            defaultValue={family}
            className="min-h-11 w-full rounded-control! border border-input bg-surface-card px-3"
            wrapLabels
            onChange={(event) => event.currentTarget.form?.requestSubmit()}
          >
            <option value="">All categories</option>
            {families.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
        </div>
        <div className="col-span-2 md:col-span-1">
          <Label htmlFor="shop-search" className="mb-2">
            Medicine or brand
          </Label>
          <div className="flex gap-2">
            <Input
              id="shop-search"
              type="search"
              name="q"
              maxLength={80}
              defaultValue={search}
              className="h-11 rounded-control!"
            />
            <Button type="submit" size="touch">
              <Search aria-hidden /> Search
            </Button>
          </div>
        </div>
      </Form>
    </SectionCard>
  );
}

export function ShopCatalogue(props: ShopCatalogueProps) {
  const {
    name,
    currency,
    basePath,
    branches,
    branchId,
    families,
    search,
    family,
    pack,
    page,
    items,
    hasMore,
    preview,
  } = props;
  const branch = branches.find(({ id }) => id === branchId)?.name ?? '';
  const filtered = Boolean(search || family);
  const home = `${basePath}?${new URLSearchParams({ branch: branchId })}`;
  function href(targetPage: number, detail?: string) {
    const params = new URLSearchParams({ branch: branchId });
    if (search) params.set('q', search);
    if (family) params.set('family', family);
    if (targetPage > 1) params.set('page', String(targetPage));
    if (detail) params.set('pack', detail);
    return `${basePath}?${params}`;
  }

  const { lines, changeQuantity, clearBasket } = useShopBasket(items);
  const scope = preview
    ? null
    : { shopKey: basePath.slice('/shop/'.length), branchId, revision: props.revision };

  return (
    <div
      className={cn(
        'px-4 py-6 text-sm text-text-body wrap-anywhere sm:px-6 lg:px-8',
        pack && 'mx-auto max-w-3xl'
      )}
    >
      <PageHeader
        variant="compact"
        eyebrow={preview ? 'Owner preview' : 'Online pharmacy'}
        heading={name}
        description={
          preview
            ? 'Explore pack sizes, estimated prices and availability.'
            : 'Order for pickup or delivery. Pay in cash when you receive your order.'
        }
        actions={
          <>
            {preview && (
              <Link href="/pharmacy/settings/online-store" className={navigation} prefetch={false}>
                <ArrowLeft aria-hidden />
                Back to settings
              </Link>
            )}
            {scope ? (
              <MyOrders scope={scope} branch={branch} currency={currency} />
            ) : (
              <StatusPill status="Checkout closed" />
            )}
          </>
        }
      />

      {pack ? (
        <Link prefetch={false} href={href(page)} className={navigation}>
          <ArrowLeft aria-hidden /> Back to results
        </Link>
      ) : (
        <>
          <ShopFilters key={href(page)} {...props} />
          {branches.length > 1 && lines.length > 0 && (
            <p className="mt-2">Changing branches clears your basket.</p>
          )}
        </>
      )}

      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 bg-surface-page py-4">
        <h2 className="flex min-w-0 items-center gap-2 text-lg">
          <MapPin aria-hidden className="size-4 shrink-0 text-accent-brand" />
          {branch}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {!pack && (filtered || page > 1) && (
            <Link
              prefetch={false}
              href={home}
              className={buttonVariants({ size: 'touch', variant: 'ghost' })}
            >
              <X aria-hidden /> Clear
            </Link>
          )}
          <ShopBasket
            scope={scope}
            onPlaced={clearBasket}
            lines={lines}
            branch={branch}
            currency={currency}
            onChange={changeQuantity}
          />
        </div>
      </div>

      {items.length ? (
        <ul className={cn('grid gap-4', !pack && 'sm:grid-cols-2 xl:grid-cols-3')}>
          {items.map((item) => (
            <li key={item.packLevelId} className="min-w-0">
              <SectionCard className={cn('flex flex-col gap-3', !pack && 'h-full')}>
                <div className="flex min-h-5 flex-wrap items-center justify-between gap-2">
                  <Eyebrow>
                    {families.find(({ value }) => value === item.family)?.label ?? item.family}
                  </Eyebrow>
                  {item.prescriptionNeeded && (
                    <StatusPill status="Prescription needed" tone="warning" />
                  )}
                </div>
                <div className={!pack ? 'flex-1' : undefined}>
                  <h3 className="text-xl">
                    {pack ? (
                      item.productName
                    ) : (
                      <Link
                        prefetch={false}
                        href={href(page, item.packLevelId)}
                        className="flex min-h-11 scroll-mt-24 items-center justify-between gap-2 rounded-control text-text-strong underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {item.productName}
                        <ChevronRight aria-hidden className="size-5 shrink-0" />
                      </Link>
                    )}
                  </h3>
                  {item.brandName && item.brandName !== item.productName && <p>{item.brandName}</p>}
                  <p className="text-text-body">
                    {item.presentation} · {item.packLabel}
                    {!pack &&
                      ` · ${item.unitsPerPack} ${item.unitsPerPack === 1 ? 'unit' : 'units'}`}
                  </p>
                </div>
                {pack && <PackFacts item={item} currency={currency} estimated />}
                {pack && item.prescriptionNeeded && <PrescriptionNotice />}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
                  {!pack && (
                    <div className="tabular-nums">
                      <strong className="text-base text-text-strong">
                        {formatOrderMoney(item.unitPriceMinor, currency)}
                      </strong>{' '}
                      per pack
                      <p className="text-success">
                        {item.availablePacks} {item.availablePacks === 1 ? 'pack' : 'packs'}{' '}
                        available
                      </p>
                    </div>
                  )}
                  <PackQuantity
                    item={item}
                    quantity={
                      lines.find((line) => line.item.packLevelId === item.packLevelId)?.quantity ??
                      0
                    }
                    onChange={changeQuantity}
                  />
                </div>
              </SectionCard>
            </li>
          ))}
        </ul>
      ) : (
        <SectionCard className="space-y-3 py-8 text-center">
          <SearchX aria-hidden className="mx-auto size-6 text-text-muted" />
          <p role="status">
            {pack
              ? 'This pack is unavailable at this branch.'
              : filtered || page > 1
                ? 'No packs found. Try another search or clear the filters.'
                : 'No packs are listed at this branch right now. Check back later.'}
          </p>
        </SectionCard>
      )}
      {!pack && (page > 1 || hasMore) && (
        <nav
          className="mt-6 flex flex-wrap items-center justify-center gap-4"
          aria-label="Catalogue pages"
        >
          {page > 1 && (
            <Link prefetch={false} className={navigation} href={href(page - 1)}>
              <ArrowLeft aria-hidden />
              Previous
            </Link>
          )}
          <span aria-current="page">Page {page}</span>
          {hasMore && (
            <Link prefetch={false} className={navigation} href={href(page + 1)}>
              Next
              <ArrowRight aria-hidden />
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
