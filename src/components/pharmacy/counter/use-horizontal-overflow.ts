'use client';

import { useScrollOverflow } from '@/components/ui/use-scroll-overflow';

export function useHorizontalOverflow<T extends HTMLElement>() {
  return useScrollOverflow<T>('horizontal');
}
