import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ usePathname: () => '/pharmacy' }));
vi.mock('next/link', () => ({ default: () => null }));
vi.mock('@/lib/breadcrumb-store', () => ({
  useBreadcrumbStore: (select: (state: { labels: Record<string, string> }) => unknown) =>
    select({ labels: {} }),
}));

import { pharmacyPageTitles } from '@/lib/pharmacy/plain-language';
import { navigation } from './sidebar';
import { routeLabels } from './topbar-breadcrumbs';

const pharmacyRoot = join(process.cwd(), 'src/app/(app)/pharmacy');
const pageRoutes = readdirSync(pharmacyRoot, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('page.tsx'))
  .map((file) => `/pharmacy/${dirname(file)}`.replace(/\/\.$/, '').replaceAll('\\', '/'))
  .filter((route) => !route.includes('[...'));
const menuHrefs = new Set(navigation.map((item) => item.href));
// Pages that answer for another page, a settings menu entry or a screen with no heading of its
// own are named by their menu entry or their parent; every other sub-page has its own label.
const NAMED_ELSEWHERE = new Set([
  '/pharmacy/reports/operations',
  '/pharmacy/settings/cameras/privacy',
  '/pharmacy/orders',
  '/pharmacy/accounts',
]);

describe('pharmacy breadcrumb names (QA pack 12)', () => {
  it('takes every shared screen name into the trail unchanged', () => {
    for (const [href, title] of Object.entries(pharmacyPageTitles))
      expect(routeLabels[href], href).toBe(title);
  });

  it('names the provider refunds screen by its page heading, not its address', () => {
    expect(routeLabels['/pharmacy/accounts/provider-refunds']).toBe('Card provider refunds');
  });

  it('gives every pharmacy sub-page a name from the menu or the shared table', () => {
    const unnamed = pageRoutes.filter(
      (route) =>
        route.split('/').length > 3 &&
        !menuHrefs.has(route) &&
        !(route in pharmacyPageTitles) &&
        !(route in routeLabels) &&
        !NAMED_ELSEWHERE.has(route)
    );
    expect(unnamed).toEqual([]);
  });

  it('keeps each shared name equal to the heading its page shows', () => {
    for (const [href, title] of Object.entries(pharmacyPageTitles)) {
      const source = readFileSync(
        join(pharmacyRoot, href.replace('/pharmacy/', ''), 'page.tsx'),
        'utf8'
      );
      // A page that reads its heading from the shared copy cannot drift from it.
      const heading = source.match(/heading[=:]\s*(?:\{?)\s*(['"])(.+?)\1/)?.[2];
      const constant = source.match(/const HEADING = (['"])(.+?)\1/)?.[2];
      const literal = heading ?? constant;
      if (literal) expect(literal, href).toBe(title);
      else expect(source, href).toMatch(/screenCopy|SHOP_SCREEN_COPY|heading/);
    }
  });

  it('lists the accounts index under the same names', () => {
    const index = readFileSync(join(pharmacyRoot, 'accounts/page.tsx'), 'utf8');
    expect(index).not.toMatch(/href: '[^']+',\s+title: '/);
    expect(index).toContain("pharmacyPageTitles['/pharmacy/accounts/provider-refunds']");
  });
});
