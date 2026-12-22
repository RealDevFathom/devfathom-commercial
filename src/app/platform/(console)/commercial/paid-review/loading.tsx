import { PlatformPageHeading } from '@/components/platform/platform-ui';
import { SectionCard } from '@/components/ui/section-card';

export default function LoadingPaidReview() {
  return (
    <div className="mx-auto max-w-[1600px]">
      <PlatformPageHeading
        eyebrow="Commercial / reconciliation"
        title="Historical Paid invoice review"
        description="Review recorded currency mismatches on invoices marked Paid."
      />
      <SectionCard className="mt-7" title="Recorded settlement mismatches">
        <p role="status" className="text-sm text-text-muted">
          Loading Paid invoices…
        </p>
      </SectionCard>
    </div>
  );
}
