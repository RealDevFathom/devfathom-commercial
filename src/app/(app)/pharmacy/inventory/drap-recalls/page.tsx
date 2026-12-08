import type { Metadata } from 'next';

import { DrapRecallReview } from '@/components/pharmacy/drap-recall-review';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { pageCapabilityAllowed } from '@/lib/pharmacy/page-capability';

export const metadata: Metadata = { title: 'DRAP recall alerts' };

export default async function DrapRecallAlertsPage() {
  // Refuse at page level a person the recall procedures would refuse anyway.
  const allowed = await pageCapabilityAllowed('pharmacyInventory.drapRecallQueue');
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy / inventory"
        heading="DRAP recall alerts"
        description="Confirm or dismiss each alert parsed from DRAP's recall pages. Stock is quarantined only after a person confirms."
      />
      {allowed ? (
        <DrapRecallReview />
      ) : (
        <SectionCard title="Permission required" titleLevel={2}>
          <p role="alert" className="text-sm text-text-muted">
            Ask your administrator for pharmacy safety access to review recall alerts.
          </p>
        </SectionCard>
      )}
    </div>
  );
}
