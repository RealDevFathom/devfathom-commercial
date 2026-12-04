'use client';

import { ScreenErrorCard } from '../error';

export default function AppError(props: React.ComponentProps<typeof ScreenErrorCard>) {
  return (
    <div className="grid place-items-center px-4 py-12 sm:py-20">
      <ScreenErrorCard {...props} />
    </div>
  );
}
