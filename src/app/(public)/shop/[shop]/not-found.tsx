import { SectionCard } from '@/components/ui/section-card';

export default function UnavailableShop() {
  return (
    <main className="mx-auto max-w-xl px-4 py-12">
      <SectionCard>
        <h1 className="text-2xl font-semibold tracking-tight">This listing is unavailable</h1>
        <p role="status" className="mt-2 text-text-muted">
          Check the link with your pharmacy or try again later.
        </p>
      </SectionCard>
    </main>
  );
}
