import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TopbarBreadcrumbs } from './topbar-breadcrumbs';

const navigation = vi.hoisted(() => ({ pathname: '' }));

vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
}));

const projectId = 'e13a5e84-16fd-45ca-b752-65a940ef4820';
const id = '6cfbf6c1-27c8-4f36-9d2a-59e839e6cebb';
vi.mock('@/lib/breadcrumb-store', () => ({
  useBreadcrumbStore: (select: (state: { labels: Record<string, string> }) => unknown) =>
    select({ labels: { [id]: id, [projectId]: 'Sample Project' } }),
}));

afterEach(cleanup);

it.each([
  [`/projects/${projectId}`, ['Projects', 'Sample Project']],
  ['/pharmacy/reports/2026', ['Pharmacy', 'Reports & Insights', '2026']],
  ['/pharmacy', ['Onboarding']],
  ['/pharmacy/counter/close', ['Pharmacy', 'Counter', 'Day close']],
  ['/pharmacy/settings/cameras', ['Pharmacy', 'Settings', 'Cameras']],
  ['/pharmacy/accounts/liquidity-kpi', ['Pharmacy', 'Accounts', 'Posted cash coverage']],
  ['/pharmacy/settings/provider-refunds', ['Pharmacy', 'Settings', 'Provider Refunds']],
  [`/pharmacy/prescriptions/${id}`, ['Pharmacy', 'Prescriptions', 'Details']],
])('labels %s', (pathname, labels) => {
  navigation.pathname = pathname;
  const { container } = render(<TopbarBreadcrumbs />);
  expect(Array.from(container.querySelectorAll('.truncate'), (crumb) => crumb.textContent)).toEqual(
    labels
  );
});
