'use client';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';

export default function ShopError({ reset }: { reset: () => void }) {
  return (
    <div className="mx-auto max-w-xl px-4 py-12">
      <SectionCard title="The catalogue could not load">
        <p role="alert">We couldn’t check current stock. No order has been placed.</p>
        <Button size="touch" className="mt-4" onClick={reset}>
          Try again
        </Button>
      </SectionCard>
    </div>
  );
}
