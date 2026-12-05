'use client';

import { ScreenErrorCard, type ErrorBoundaryProps } from '@/components/screen-error-card';

export default function RootError(props: ErrorBoundaryProps) {
  return (
    <main className="grid min-h-screen place-items-center bg-surface-page p-4">
      <ScreenErrorCard {...props} />
    </main>
  );
}
