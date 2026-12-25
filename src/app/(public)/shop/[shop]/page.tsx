import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { ShopCatalogue } from '@/components/pharmacy/store/storefront/shop-catalogue';
import { publicCatalogue, type ShopParams } from '@/lib/pharmacy/store/catalog/read';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Pharmacy store',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
};

export default async function ShopPage({
  params,
  searchParams,
}: {
  params: Promise<{ shop: string }>;
  searchParams: Promise<ShopParams>;
}) {
  const { shop } = await params;
  const request = new Request('http://local', { headers: await headers() });
  const catalogue = await publicCatalogue(request, shop, await searchParams);
  if (!catalogue) notFound();
  const { scopeKey, ...props } = catalogue;
  return (
    <main className="min-h-dvh bg-surface-page text-text-body">
      <div className="mx-auto max-w-7xl">
        <ShopCatalogue key={scopeKey} {...props} />
      </div>
    </main>
  );
}
