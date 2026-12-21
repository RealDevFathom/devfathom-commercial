import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { Skeleton } from '@/components/ui/skeleton';

/** The loading state has the shape of the page: a header, then a card with a table in it. */
export default function PharmacyBrandMixLoading() {
  return (
    <div aria-label="Loading Brand mix" className="min-w-0 space-y-6" role="status">
      <PageHeader
        eyebrow="Pharmacy procurement"
        heading="Brand mix"
        description="Loading the brands you stock."
      />
      <SectionCard title="Loading">
        <Skeleton className="h-24 w-full" />
      </SectionCard>
      <SectionCard title="Loading">
        <Skeleton className="h-64 w-full" />
      </SectionCard>
    </div>
  );
}
