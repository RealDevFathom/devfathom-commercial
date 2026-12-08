import type { Metadata } from 'next';

import { PageHeader } from '@/components/ui/page-header';

import { RefundReviewWorkspace } from './refund-review-workspace';

export const metadata: Metadata = { title: 'Refunds waiting for a person · Pharmacy accounts' };

export default async function RefundReviewsPage({
  searchParams,
}: {
  searchParams: Promise<{ branch?: string | string[] }>;
}) {
  const { branch } = await searchParams;
  const focusBranchId = typeof branch === 'string' ? branch : undefined;
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy accounts"
        heading="Refunds waiting for a person"
        description="Card and wallet refunds that did not finish. Until each one is settled, the shift and day cannot close."
      />
      <RefundReviewWorkspace focusBranchId={focusBranchId} />
    </div>
  );
}
