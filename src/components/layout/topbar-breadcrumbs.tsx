'use client';

import { useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ChevronRight } from 'lucide-react';
import { useBreadcrumbStore } from '@/lib/breadcrumb-store';
import { pharmacyPageTitles } from '@/lib/pharmacy/navigation-titles';
import { cn } from '@/lib/utils';
import { navigation } from './sidebar';
import { hotelTasks } from '@/lib/hotel/navigation';

export const routeLabels: Record<string, string> = {
  '/dashboard': 'Dashboard',
  '/projects': 'Projects',
  '/projects/import': 'Import',
  '/clients': 'Clients',
  '/notes': 'Notes',
  '/email': 'Email',
  '/finance': 'Finance',
  '/meetings': 'Meetings',
  '/chat': 'Chat',
  '/team': 'Team',
  '/team/stats': 'Insights',
  '/hr': 'HR & Leave',
  '/reviews': 'Reviews',
  '/audit-logs': 'Audit Log',
  '/api-docs': 'API Access',
  '/settings': 'Settings',
  ...Object.fromEntries(hotelTasks.map(({ href, label }) => [href, label])),
  '/hotel/settings/property': 'Property',
  '/hotel/settings/rooms': 'Rooms',
  '/hotel/settings/meal-plans': 'Meal plans',
  '/hotel/settings/spaces': 'Function spaces',
  '/hotel/settings/extras': 'Extras',
  '/hotel/settings/journey': 'Guest messages',
  // Pharmacy screens use the one shared name each screen is called by.
  ...pharmacyPageTitles,
};

const idSegment =
  /^(?:[0-9]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{24,32}|c[a-z0-9]{24}|[0-9a-hjkmnp-tv-z]{26})$/i;

function looksLikeId(value: string) {
  return !/^\d{4}$/.test(value) && idSegment.test(value);
}

function formatSegment(segment: string) {
  return segment
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

const linkableDetailRoute = /^\/(projects|clients|notes|team|meetings)\/[^/]+$/;
const subscribeToHydration = () => () => {};

function isLinkableBreadcrumb(href: string, isPharmacyDestination: boolean) {
  return (
    href in routeLabels ||
    (href !== '/pharmacy' && isPharmacyDestination) ||
    linkableDetailRoute.test(href)
  );
}

export function TopbarBreadcrumbs() {
  const pathname = usePathname();
  const breadcrumbLabels = useBreadcrumbStore((state) => state.labels);
  const mounted = useSyncExternalStore(
    subscribeToHydration,
    () => true,
    () => false
  );

  // A cached layout can observe the destination pathname before its server
  // markup has hydrated. Keep that first render route-inert, then derive every
  // label from the live pathname once hydration has completed.
  if (!mounted) return null;

  const segments = pathname.split('/').filter(Boolean);
  const inPharmacy = segments[0] === 'pharmacy';
  const pharmacyMenuLabels = inPharmacy
    ? new Map(
        navigation
          .filter(({ group }) => group === 'Pharmacy')
          .map(({ href, label }) => [href, label])
      )
    : undefined;

  const breadcrumbs = segments.map((segment, index) => {
    const href = `/${segments.slice(0, index + 1).join('/')}`;
    const registeredLabel = Object.hasOwn(breadcrumbLabels, segment)
      ? breadcrumbLabels[segment]?.trim()
      : undefined;
    // On a deeper page, Pharmacy is the workspace, not the Onboarding destination.
    const menuLabel =
      href === '/pharmacy' && index !== segments.length - 1
        ? 'Pharmacy'
        : pharmacyMenuLabels?.get(href);
    return {
      label:
        registeredLabel ||
        (looksLikeId(segment)
          ? 'Details'
          : menuLabel || routeLabels[href] || formatSegment(segment)),
      href,
      linkable: isLinkableBreadcrumb(href, pharmacyMenuLabels?.has(href) ?? false),
    };
  });

  return breadcrumbs.map((crumb, index) => (
    <div key={crumb.href} className="flex min-w-0 items-center gap-1">
      {index > 0 && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50" />}
      {index === breadcrumbs.length - 1 || !crumb.linkable ? (
        <span
          className={cn(
            'truncate',
            index === breadcrumbs.length - 1
              ? 'font-medium text-foreground'
              : 'text-muted-foreground'
          )}
          aria-current={index === breadcrumbs.length - 1 ? 'page' : undefined}
        >
          {crumb.label}
        </span>
      ) : (
        <Link
          href={crumb.href}
          className={cn(
            'truncate text-muted-foreground transition-colors hover:text-foreground',
            // Pharmacy screens are used on touch devices: a link is at least 44px tall.
            inPharmacy &&
              'inline-flex min-h-11 items-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
          )}
        >
          {crumb.label}
        </Link>
      )}
    </div>
  ));
}
