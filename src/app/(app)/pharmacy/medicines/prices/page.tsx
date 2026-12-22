import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui/page-header';
import { PriceNotices } from '@/components/pharmacy/medicines/price-notices';

export const metadata: Metadata = { title: 'Medicine price intelligence' };

export default function MedicinePricesPage() {
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy / medicines"
        heading="Price intelligence"
        description="Find current pack prices and review DRAP price notices. All prices are in Pakistani rupees. Notices do not change the price printed on a pack."
      />
      <PriceNotices />
    </div>
  );
}
