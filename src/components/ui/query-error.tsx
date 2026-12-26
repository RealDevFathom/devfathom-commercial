import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';

export function QueryError({ subject, onRetry }: { subject: string; onRetry: () => void }) {
  return (
    <SectionCard role="alert" className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-foreground">
        We couldn’t load {subject}. Try again to see the latest data.
      </p>
      <Button type="button" size="touch" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </SectionCard>
  );
}
