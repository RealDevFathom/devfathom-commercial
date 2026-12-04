'use client';

import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';

type ErrorBoundaryProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

export function ScreenErrorCard({ error, reset }: ErrorBoundaryProps) {
  const digest = error?.digest;

  return (
    <SectionCard className="w-full max-w-lg space-y-4 font-sans">
      <h1 className="font-display text-lg font-semibold tracking-tight text-text-strong">
        Screen unavailable
      </h1>
      <p className="text-sm leading-relaxed text-text-body">
        This screen could not be opened. Your work so far is safe. Try again, or tell the owner if
        it keeps happening.
      </p>
      <Button size="touch" type="button" onClick={reset}>
        Try again
      </Button>
      {digest ? (
        <p className="font-mono text-xs break-all text-text-muted">Reference: {digest}</p>
      ) : null}
    </SectionCard>
  );
}

export default function RootError(props: ErrorBoundaryProps) {
  return (
    <main className="grid min-h-screen place-items-center bg-surface-page p-4">
      <ScreenErrorCard {...props} />
    </main>
  );
}
