import { SectionCard } from '@/components/ui/section-card';

export default function LoadingStore() {
  return (
    <div className="mx-auto max-w-7xl px-4 py-8">
      <SectionCard>
        <p role="status">Checking prices and stock…</p>
      </SectionCard>
    </div>
  );
}
