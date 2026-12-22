import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { DashboardSalesFilter, useDashboardSalesPeriod } from './dashboard-sales-filter';

const navigation = vi.hoisted(() => ({ search: '', push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => navigation,
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(navigation.search),
}));
function Filter({ resolve = false }: { resolve?: boolean }) {
  const control = useDashboardSalesPeriod('2026-12-01');
  return (
    <>
      <DashboardSalesFilter
        key={navigation.search}
        control={control}
        resolved={resolve ? control.period : undefined}
      />
      <output>{JSON.stringify(control.input)}</output>
    </>
  );
}
beforeEach(() => {
  navigation.search = '';
  vi.clearAllMocks();
});
const params = (url: string) => Object.fromEntries(new URL(url, 'http://localhost').searchParams);
it('opens Live today and writes canonical dates without discarding other query fields', () => {
  navigation.search = 'branch=synthetic';
  render(<Filter resolve />);
  expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: 'All-time sales' })).toHaveAttribute(
    'aria-pressed',
    'false'
  );
  expect(params(navigation.replace.mock.calls[0][0])).toEqual({
    branch: 'synthetic',
    view: 'live',
    preset: 'today',
    from: '2026-12-01',
    to: '2026-12-01',
  });
  expect(screen.getByText('1 Dec 2026')).toBeVisible();
});
it('switches to All-time sales; restored URLs select the same view and dates on back or refresh', () => {
  const page = render(<Filter />);
  fireEvent.click(screen.getByRole('button', { name: 'All-time sales' }));
  expect(navigation.push.mock.calls[0][0]).toBe('/dashboard?view=all-time&preset=all');
  navigation.search = 'view=all-time&preset=custom&from=2025-01-01&to=2025-12-31';
  page.rerender(<Filter />);
  expect(screen.getByRole('button', { name: 'All-time sales' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  expect(screen.getByLabelText('From')).toHaveValue('2025-01-01');
  expect(screen.getByLabelText('To')).toHaveValue('2025-12-31');
  expect(screen.getByText('1 Jan – 31 Dec 2025')).toBeVisible();
  navigation.search = 'view=live&preset=today&from=2026-12-01&to=2026-12-01';
  page.rerender(<Filter />);
  expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByLabelText('From')).toBeNull();
});
it('keeps a shared relative period relative instead of freezing the dates beside it', () => {
  // A "This month" link copied on 15 November and opened on 1 December.
  navigation.search = 'view=live&preset=month&from=2026-11-01&to=2026-11-15';
  render(<Filter resolve />);
  expect(document.querySelector('output')).toHaveTextContent('"preset":"month"');
  expect(params(navigation.replace.mock.calls[0][0])).toMatchObject({
    preset: 'month',
    from: '2026-12-01',
    to: '2026-12-01',
  });
});
it('offers the same periods in both views, plus All time in All-time sales', () => {
  const labels = () => [...document.querySelectorAll('option')].map((o) => o.textContent);
  const page = render(<Filter />);
  const shared = [
    'Today',
    'Yesterday',
    'This week',
    'This month',
    'Last month',
    'This year',
    'Custom range',
  ];
  expect(labels()).toEqual(shared);
  navigation.search = 'view=all-time&preset=all';
  page.rerender(<Filter />);
  expect(labels()).toEqual(['All time', ...shared]);
});
it('applies a custom range as one URL update and rejects malformed links', () => {
  navigation.search = 'view=live&preset=custom&from=2026-11-01&to=2026-11-30';
  const page = render(<Filter />);
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-10' } });
  fireEvent.click(screen.getByRole('button', { name: 'Show range' }));
  expect(navigation.push).toHaveBeenCalledTimes(1);
  expect(params(navigation.push.mock.calls[0][0])).toEqual({
    view: 'live',
    preset: 'custom',
    from: '2026-11-10',
    to: '2026-11-30',
  });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-01' } });
  expect(screen.getByRole('button', { name: 'Show range' })).toBeDisabled();
  navigation.search = 'view=live&preset=all&from=invalid';
  page.rerender(<Filter />);
  expect(
    screen.getByText("That dashboard link wasn't valid, so it shows Live for today.")
  ).toBeVisible();
});

it('explains the 366-day limit for the picker and shared links', () => {
  navigation.search = 'view=live&preset=custom&from=2024-01-01&to=2024-12-31';
  const page = render(<Filter />);
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2025-01-01' } });
  expect(screen.getByRole('button', { name: 'Show range' })).toBeDisabled();
  expect(screen.getByText('Choose a custom range of 366 days or fewer.')).toBeVisible();
  navigation.search = 'view=live&preset=custom&from=2024-01-01&to=2025-01-01';
  page.rerender(<Filter resolve />);
  expect(screen.getByText('Choose a custom range of 366 days or fewer.')).toBeVisible();
  expect(navigation.replace).not.toHaveBeenCalled();
});

it.each([
  ['', { view: 'live', preset: 'today' }],
  ['view=all-time', { view: 'all-time', preset: 'all' }],
  ['view=live&preset=month&from=2026-11-01&to=2026-11-29', { view: 'live', preset: 'month' }],
  [
    'from=2026-11-01&to=2026-11-29',
    { view: 'live', preset: 'custom', from: '2026-11-01', to: '2026-11-29' },
  ],
] as const)(
  'keeps the trade query input stable across the URL rewrite of %s',
  (search, expected) => {
    navigation.search = search;
    const page = render(<Filter resolve />);
    const input = () => JSON.parse(document.querySelector('output')!.textContent!);
    expect(input()).toEqual(expected);
    navigation.search = new URL(
      navigation.replace.mock.calls[0][0],
      'http://localhost'
    ).search.slice(1);
    page.rerender(<Filter resolve />);
    expect(input()).toEqual(expected);
  }
);
