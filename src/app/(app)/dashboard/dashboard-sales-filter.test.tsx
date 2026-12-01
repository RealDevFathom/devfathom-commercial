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
it('opens Live today and writes canonical dates without discarding other query fields', () => {
  navigation.search = 'branch=synthetic';
  render(<Filter resolve />);
  expect(screen.getByRole('button', { name: 'Live sales' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  const url = new URL(navigation.replace.mock.calls[0][0], 'http://localhost');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    branch: 'synthetic',
    view: 'live',
    preset: 'today',
    from: '2026-12-01',
    to: '2026-12-01',
  });
});
it('switches to lifetime; restored URLs select the same mode and dates on back or refresh', () => {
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
  navigation.search = 'view=live&preset=today&from=2026-12-01&to=2026-12-01';
  page.rerender(<Filter />);
  expect(screen.getByRole('button', { name: 'Live sales' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
});
it('applies a custom range as one URL update and rejects malformed links', () => {
  navigation.search = 'view=live&preset=custom&from=2026-11-01&to=2026-11-30';
  const page = render(<Filter />);
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-10' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply range' }));
  expect(navigation.push.mock.calls[0][0]).toContain('from=2026-11-10&to=2026-11-30');
  navigation.search = 'view=live&preset=all&from=invalid';
  page.rerender(<Filter />);
  expect(screen.getByText('Invalid sales link. Showing Live sales for today.')).toBeVisible();
});
