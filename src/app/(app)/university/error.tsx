'use client';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
export default function OfficeError({ retry }: { retry: () => void }) {
  return (
    <SectionCard title="The university office could not load">
      <p role="alert" className="mb-4 text-text-muted">
        Try loading the office again to see its current records.
      </p>
      <Button type="button" onClick={retry}>
        Try again
      </Button>
    </SectionCard>
  );
}
