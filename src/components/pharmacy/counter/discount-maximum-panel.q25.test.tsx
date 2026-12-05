import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DiscountMaximumPanel } from './discount-maximum-panel';

const { settings } = vi.hoisted(() => ({
  settings: { maxDiscountBps: 1_250, canChange: false },
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    approvalAuthenticator: { mode: { useQuery: () => ({ data: { required: false } }) } },
    pharmacySales: {
      discountMaximum: { useQuery: () => ({ data: settings }) },
      saveDiscountMaximum: { useMutation: () => ({}) },
    },
  },
}));

it.each([false, true])('shows the cap without a permission key (can change: %s)', (canChange) => {
  settings.canChange = canChange;
  const { container } = render(<DiscountMaximumPanel branchId="branch" />);

  expect(container).not.toHaveTextContent(/pharmacy:discount|pharmacy\.discount\.override/);
  expect(
    screen.getByText(
      'No one can give more than 12.5%. If your discount needs approval, ask a manager for their PIN.'
    )
  ).toBeInTheDocument();
});

it('does not invent a cap when none is set', () => {
  settings.maxDiscountBps = 10_000;
  settings.canChange = false;
  render(<DiscountMaximumPanel branchId="branch" />);

  expect(screen.getByText(/No maximum discount is set yet/)).toBeInTheDocument();
  expect(screen.queryByText(/No one can give more than/)).not.toBeInTheDocument();
});
