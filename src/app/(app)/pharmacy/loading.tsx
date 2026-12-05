import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { Skeleton } from '@/components/ui/skeleton';

export default function PharmacyLoading() {
  return (
    <div role="status" className="min-w-0">
      <PageHeader heading="Loading..." />
      <SectionCard aria-hidden="true" className="space-y-4">
        <Skeleton className="h-5 w-32 motion-reduce:animate-none" />
        <Skeleton className="h-10 w-full motion-reduce:animate-none" />
        <Skeleton className="h-10 w-full motion-reduce:animate-none" />
        <Skeleton className="h-10 w-full motion-reduce:animate-none" />
      </SectionCard>
    </div>
  );
}
