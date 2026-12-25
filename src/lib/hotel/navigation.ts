import type { Action } from '@/lib/abac/policies';

export type HotelCapability = Extract<Action, `hotel:${string}`>;

// The same task links drive the navigation, the staff landing and handoffs
// between workspaces. The server rechecks the selected property on each read.
export const hotelTasks = [
  {
    label: 'Reservations',
    href: '/hotel/reservations',
    module: 'hotel-reservations',
    capability: 'hotel:reservations',
  },
  {
    label: 'Availability',
    href: '/hotel/availability',
    module: 'hotel-reservations',
    capability: 'hotel:reservations',
  },
  {
    label: 'Front desk',
    href: '/hotel/front-desk',
    module: 'hotel-front-desk',
    capability: 'hotel:front-desk',
  },
  {
    label: 'Housekeeping',
    href: '/hotel/rooms',
    module: 'hotel-core',
    capability: 'hotel:housekeeping',
  },
  {
    label: 'Banquets and events',
    href: '/hotel/banquets',
    module: 'hotel-banquets',
    capability: 'hotel:banquets',
  },
  {
    label: 'Maintenance',
    href: '/hotel/maintenance',
    module: 'hotel-maintenance',
    capability: 'hotel:maintenance',
  },
  { label: 'Folios', href: '/hotel/folio', module: 'hotel-folio', capability: 'hotel:folio' },
  {
    label: 'Payments',
    href: '/hotel/payments',
    module: 'hotel-payments',
    capability: 'hotel:payments',
  },
  {
    label: 'Night audit',
    href: '/hotel/night-audit',
    module: 'hotel-night-audit',
    capability: 'hotel:night-audit',
  },
  {
    label: 'Booking channels',
    href: '/hotel/channels',
    module: 'hotel-channels',
    capability: 'hotel:channels',
  },
  {
    label: 'Travel agents',
    href: '/hotel/agents',
    module: 'hotel-agents',
    capability: 'hotel:agents',
  },
  {
    label: 'Guest journey',
    href: '/hotel/upsell',
    module: 'hotel-upsell',
    capability: 'hotel:marketing',
  },
  {
    label: 'Campaigns',
    href: '/hotel/marketing',
    module: 'hotel-marketing',
    capability: 'hotel:marketing',
  },
  {
    label: 'Partner API and GL',
    href: '/hotel/api',
    module: 'hotel-api',
    capability: 'hotel:api-admin',
  },
  {
    label: 'Central reservations',
    href: '/hotel/central-reservations',
    module: 'hotel-crs',
    capability: 'hotel:reservations',
  },
  {
    label: 'Hotel reports',
    href: '/hotel/reports',
    module: 'hotel-reports',
    capability: 'hotel:reports-financial',
  },
  {
    label: 'Rates',
    href: '/hotel/settings/rates',
    module: 'hotel-core',
    capability: 'hotel:rates',
  },
] as const satisfies readonly {
  label: string;
  href: string;
  module: string;
  capability: HotelCapability;
}[];

export type HotelTask = (typeof hotelTasks)[number];
export type HotelWorkspace = { branchId: string; name: string; tasks: HotelTask[] };

export function hotelWorkspaces(
  properties: readonly {
    branchId: string;
    name: string;
    capabilities: readonly HotelCapability[];
  }[],
  modules: readonly string[]
): HotelWorkspace[] {
  if (!modules.includes('hotel-core')) return [];
  return properties
    .map(({ branchId, name, capabilities }) => ({
      branchId,
      name,
      tasks: hotelTasks.filter(
        ({ module, capability }) => modules.includes(module) && capabilities.includes(capability)
      ),
    }))
    .filter(({ tasks }) => tasks.length > 0);
}
