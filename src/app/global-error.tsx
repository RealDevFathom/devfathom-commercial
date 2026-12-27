'use client';

import './globals.css';
import { ScreenErrorCard, type ErrorBoundaryProps } from '@/components/screen-error-card';

/** Catches errors in the root layout. It replaces that layout, so it renders its own document. */
export default function GlobalError(props: ErrorBoundaryProps) {
  return (
    <html lang="en" data-theme="light" className="h-full">
      <body className="min-h-full">
        <main className="grid min-h-screen place-items-center bg-surface-page p-4">
          <ScreenErrorCard {...props} />
        </main>
      </body>
    </html>
  );
}
