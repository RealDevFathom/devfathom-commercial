'use client';

import { ScreenErrorCard, type ErrorBoundaryProps } from '@/components/screen-error-card';

export default function AppError(props: ErrorBoundaryProps) {
  return (
    <div className="grid place-items-center px-4 py-12 sm:py-20">
      <ScreenErrorCard {...props} />
    </div>
  );
}
