import posthog from 'posthog-js';
import { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';

export type ErrorBoundaryProps = {
  error: unknown;
  retry?: () => void;
  reset: () => void;
};

export function ScreenErrorCard({ error, retry, reset }: ErrorBoundaryProps) {
  const digest =
    typeof error === 'object' && error !== null && 'digest' in error ? error.digest : undefined;

  // An error boundary catches the error before PostHog's autocapture can see it.
  useEffect(() => {
    posthog.captureException(error);
  }, [error]);

  return (
    <SectionCard className="w-full max-w-lg space-y-4 font-sans">
      <h1 className="font-display text-lg font-semibold tracking-tight text-text-strong">
        Screen unavailable
      </h1>
      <p className="text-sm leading-relaxed text-text-body">
        This screen could not be opened. Your work so far is safe. Try again, or tell the owner if
        it keeps happening.
      </p>
      <Button size="touch" type="button" onClick={typeof retry === 'function' ? retry : reset}>
        Try again
      </Button>
      {typeof digest === 'string' && digest.trim().length > 0 ? (
        <p className="font-mono text-xs break-all text-text-muted">Reference: {digest}</p>
      ) : null}
    </SectionCard>
  );
}
