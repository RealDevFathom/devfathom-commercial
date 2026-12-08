import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { OnboardingCashClosing } from './onboarding-cash-closing';

const mocks = vi.hoisted(() => ({
  modes: vi.fn(),
  hour: vi.fn(),
  setMode: vi.fn(),
  saveHour: vi.fn(),
  invalidate: vi.fn(async () => undefined),
  refetchHour: vi.fn(async () => ({})),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      pharmacyBranchAssignments: { cashModes: { invalidate: mocks.invalidate } },
    }),
    pharmacyBranchAssignments: {
      cashModes: { useQuery: mocks.modes },
      setCashMode: { useMutation: () => ({ mutateAsync: mocks.setMode, isPending: false }) },
    },
    pharmacySales: {
      dayEndHour: { useQuery: mocks.hour },
      saveDayEndHour: { useMutation: () => ({ mutateAsync: mocks.saveHour, isPending: false }) },
    },
  },
}));

const BRANCH = { id: 'branch-a', name: 'Main', code: 'MAIN', cashShiftsEnabled: false };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.modes.mockReturnValue({ data: [BRANCH] });
  mocks.hour.mockReturnValue({
    data: { scheduledHour: 0, revision: 3 },
    refetch: mocks.refetchHour,
  });
  mocks.setMode.mockResolvedValue({ enabled: true });
  mocks.saveHour.mockResolvedValue({ fromBusinessDay: '2026-12-10' });
});
afterEach(cleanup);

it('starts on closing cash once a day, with nothing to save until the owner changes it', () => {
  render(<OnboardingCashClosing />);
  expect(screen.getByRole('radio', { name: /Close cash once a day/ })).toBeChecked();
  expect(screen.getByRole('radio', { name: /Close cash every shift/ })).not.toBeChecked();
  expect(screen.getByLabelText('The business day ends at', { selector: 'select' })).toHaveValue(
    '0'
  );
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(mocks.setMode).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: 'Open branch settings' })).toHaveAttribute(
    'href',
    '/pharmacy/settings/branches'
  );
});

it('writes the choice and the day-end hour through the branch setting procedures', async () => {
  render(<OnboardingCashClosing />);
  fireEvent.click(screen.getByRole('radio', { name: /Close cash every shift/ }));
  fireEvent.change(screen.getByLabelText('The business day ends at', { selector: 'select' }), {
    target: { value: '5' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved for Main.'));
  expect(mocks.setMode).toHaveBeenCalledWith({ branchId: 'branch-a', enabled: true });
  expect(mocks.saveHour).toHaveBeenCalledWith({
    branchId: 'branch-a',
    revision: 3,
    dayEndsAtHour: 5,
  });
});

it('writes only what changed, and the once-a-day choice as not shifts', async () => {
  mocks.modes.mockReturnValue({ data: [{ ...BRANCH, cashShiftsEnabled: true }] });
  render(<OnboardingCashClosing />);
  expect(screen.getByRole('radio', { name: /Close cash every shift/ })).toBeChecked();
  fireEvent.click(screen.getByRole('radio', { name: /Close cash once a day/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mocks.setMode).toHaveBeenCalled());
  expect(mocks.setMode).toHaveBeenCalledWith({ branchId: 'branch-a', enabled: false });
  expect(mocks.saveHour).not.toHaveBeenCalled();
});

it("shows the server's refusal and does not touch the hour when the mode is refused", async () => {
  mocks.setMode.mockRejectedValue(new Error('Close the open shifts first.'));
  render(<OnboardingCashClosing />);
  fireEvent.click(screen.getByRole('radio', { name: /Close cash every shift/ }));
  fireEvent.change(screen.getByLabelText('The business day ends at', { selector: 'select' }), {
    target: { value: '2' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent('Close the open shifts first.')
  );
  expect(mocks.saveHour).not.toHaveBeenCalled();
});

it('shows nothing to someone who is not the owner, and handles load, error and no branches', () => {
  mocks.modes.mockReturnValue({ data: null });
  const view = render(<OnboardingCashClosing />);
  expect(view.container).toBeEmptyDOMElement();
  mocks.modes.mockReturnValue({ data: undefined });
  view.rerender(<OnboardingCashClosing />);
  expect(screen.getByRole('status')).toHaveTextContent('Loading');
  mocks.modes.mockReturnValue({ isError: true, refetch: vi.fn() });
  view.rerender(<OnboardingCashClosing />);
  expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
  mocks.modes.mockReturnValue({ data: [] });
  view.rerender(<OnboardingCashClosing />);
  expect(screen.getByText(/Add a branch/)).toBeVisible();
});

it('says nothing was saved when the choice itself is refused', async () => {
  mocks.setMode.mockRejectedValue(new Error('Close the open shifts first.'));
  render(<OnboardingCashClosing />);
  fireEvent.click(screen.getByRole('radio', { name: /Close cash every shift/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Nothing was saved.'));
});

it('says the choice was saved when only the day-end hour fails', async () => {
  mocks.saveHour.mockRejectedValue(new Error('Someone else changed this. Reload and try again.'));
  render(<OnboardingCashClosing />);
  fireEvent.click(screen.getByRole('radio', { name: /Close cash every shift/ }));
  fireEvent.change(screen.getByLabelText('The business day ends at', { selector: 'select' }), {
    target: { value: '5' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Your cash closing choice was saved, but the time the business day ends was not.'
    )
  );
  expect(screen.getByRole('alert')).not.toHaveTextContent('Nothing was saved');
  expect(mocks.setMode).toHaveBeenCalledTimes(1);
});
