import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationalFinance } from './operational-finance';

const hooks = vi.hoisted(() => ({ query: vi.fn(), grants: vi.fn() }));
vi.mock('@/components/entitlements-provider', () => ({ useEntitlements: hooks.grants }));
vi.mock('@/lib/trpc', () => ({
  trpc: { operationalFinance: { summary: { useQuery: hooks.query } } },
}));

const branches = [
  { id: 'first', name: 'Main' },
  { id: 'second', name: 'North' },
];
const view = {
  organizationId: 'tenant',
  vertical: 'PHARMACY',
  enabledModules: ['finance', 'pharmacy-finance', 'pharmacy-reports'],
};
const report = {
  branch: branches[0],
  branches,
  from: '2026-02-01',
  to: '2026-02-15',
  figures: [
    { label: 'Posted profit', amount: '-4.00', currency: 'USD' },
    { label: 'Posted profit', amount: '123.00', currency: 'PKR' },
  ],
  coverage: 'Posted entries only.',
  href: '/pharmacy/accounts/balance-sheet?branch=first',
};

describe('Branch activity', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hooks.grants.mockReturnValue(view);
    hooks.query.mockReturnValue({ data: report });
  });
  afterEach(cleanup);

  it('does not request a specialist report with only Finance enabled', () => {
    hooks.grants.mockReturnValue({ ...view, enabledModules: ['finance'] });
    const { container } = render(<OperationalFinance />);
    expect(hooks.query).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps currencies distinct and clears the branch selection when the organization changes', () => {
    const { rerender, container } = render(<OperationalFinance />);
    expect(screen.getByText('USD -4.00')).toBeVisible();
    expect(screen.getByText('PKR 123.00')).toBeVisible();
    expect(screen.getByRole('link', { name: 'View source report' })).toHaveAttribute(
      'href',
      report.href
    );
    fireEvent.change(container.querySelector('select')!, { target: { value: 'second' } });
    expect(hooks.query.mock.lastCall?.[0]).toEqual({ branchId: 'second' });
    hooks.grants.mockReturnValue({ ...view, organizationId: 'another' });
    rerender(<OperationalFinance />);
    expect(hooks.query.mock.lastCall?.[0]).toEqual({ branchId: undefined });
  });

  it('does not show cached figures when a branch is unavailable', () => {
    hooks.query.mockReturnValue({ isLoading: true });
    const { rerender, container } = render(<OperationalFinance />);
    expect(screen.getByRole('status')).toBeVisible();
    const refetch = vi.fn();
    hooks.query.mockReturnValue({ data: report, isError: true, refetch });
    rerender(<OperationalFinance />);
    expect(screen.queryByText('PKR 123.00')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reload report' }));
    expect(refetch).toHaveBeenCalledOnce();
    hooks.query.mockReturnValue({ data: null });
    rerender(<OperationalFinance />);
    expect(container).toBeEmptyDOMElement();
  });
});
