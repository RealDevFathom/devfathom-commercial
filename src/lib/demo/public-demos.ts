import type { LoginVertical } from '@/app/login/vertical';

export type DemoVertical = Exclude<LoginVertical, 'default'>;

export const demos = {
  agency: {
    name: 'Agency',
    workspace: 'Bluepeak App',
    description: 'Assign a design task, review the work and prepare a client invoice.',
  },
  restaurant: {
    name: 'Restaurant',
    workspace: 'Karahi Khaas',
    description: 'Take a table order, run the kitchen ticket and settle the bill.',
  },
  pharmacy: {
    name: 'Pharmacy',
    workspace: 'Sehat Pharmacy',
    description: 'Ring up a sale, check the batches and see what’s left on the shelf.',
  },
  hotel: {
    name: 'Hospitality',
    workspace: 'Cedar House',
    description: 'Release a room after repairs, record cleaning and inspect it for guests.',
  },
} satisfies Record<DemoVertical, { name: string; workspace: string; description: string }>;

export function isDemoVertical(slug: string): slug is DemoVertical {
  return Object.hasOwn(demos, slug);
}

export function demoVerticalForPath(pathname: string) {
  const slug = pathname.slice('/demo/'.length);
  return pathname.startsWith('/demo/') && isDemoVertical(slug) ? slug : null;
}
