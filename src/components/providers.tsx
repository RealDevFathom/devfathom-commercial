'use client';

import { usePathname } from 'next/navigation';
import { LazyMotion, domMax } from 'motion/react';
import { AppProviders } from '@/components/app-providers';
import { ThemeProvider } from '@/components/theme-provider';
import { demoVerticalForPath } from '@/lib/demo/public-demos';

export function Providers({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  // The public samples need only Studio appearance and motion. Keep Auth.js
  // and tenant data providers on the separate, gated /demo/restaurants flow.
  if (pathname === '/demo' || demoVerticalForPath(pathname)) {
    return (
      <ThemeProvider>
        <LazyMotion features={domMax}>{children}</LazyMotion>
      </ThemeProvider>
    );
  }

  // The login page only needs Auth.js' signIn helper. Keeping app-wide
  // providers out of this route avoids hydrating realtime, TRPC, tooltips,
  // theming, and Motion before the user can interact with the form.
  if (
    pathname === '/login' ||
    pathname.startsWith('/login/') ||
    pathname === '/apply' ||
    pathname.startsWith('/apply/') ||
    pathname === '/student' ||
    pathname.startsWith('/student/') ||
    pathname === '/terminal' ||
    pathname === '/pos' ||
    pathname === '/kds'
  ) {
    return <>{children}</>;
  }

  return <AppProviders>{children}</AppProviders>;
}
