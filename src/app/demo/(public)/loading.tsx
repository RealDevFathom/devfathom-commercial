import { SectionCard } from '@/components/ui/section-card';

export default function LoadingDemo() {
  return (
    <SectionCard role="status" aria-busy="true">
      <p>Opening the demo with sample data…</p>
    </SectionCard>
  );
}
