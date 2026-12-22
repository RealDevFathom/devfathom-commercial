import type { LoginVertical } from '@/app/login/vertical';

// The University preview works independently of live tenant provisioning.
export type DemoVertical = Exclude<LoginVertical, 'default'> | 'university';

export const demos = {
  pharmacy: {
    name: 'Pharmacy',
    workspace: 'Sehat Pharmacy',
    description: 'Check batches, ring up a sale and see the stock change.',
  },
  restaurant: {
    name: 'Restaurant',
    workspace: 'Karahi Khaas',
    description: 'Take a table order, prepare each dish and settle the bill.',
  },
  hotel: {
    name: 'Hotel',
    workspace: 'Cedar House',
    description: 'Release a room after repairs, clean it and inspect it for guests.',
  },
  university: {
    name: 'University',
    workspace: 'Pilot University',
    description: 'Register for a course, manage a waitlist and issue tuition challans.',
  },
  agency: {
    name: 'Agency',
    workspace: 'Bluepeak',
    description: 'Assign a software or marketing project, review the work and invoice the client.',
  },
} satisfies Record<DemoVertical, { name: string; workspace: string; description: string }>;

export function isDemoVertical(slug: string): slug is DemoVertical {
  return Object.hasOwn(demos, slug);
}

export function demoVerticalForPath(pathname: string) {
  const slug = pathname.slice('/demo/'.length);
  return pathname.startsWith('/demo/') && isDemoVertical(slug) ? slug : null;
}
