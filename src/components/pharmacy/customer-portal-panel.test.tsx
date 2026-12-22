import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { selectFieldControl } from '@/lib/testing/select-field';
import { CustomerPortalPanel } from './customer-portal-panel';

const queue = { requests: [], canSendCodes: false };
const mocks = vi.hoisted(() => ({
  customers: vi.fn(),
  mint: vi.fn(),
  queue: vi.fn(),
}));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({}) };
  return {
    trpc: {
      useUtils: () => ({}),
      pharmacyOrdering: {
        branches: {
          useQuery: () => ({
            data: {
              branches: [
                { id: 'fixture', name: 'Pharmacy' },
                { id: 'other', name: 'Other branch' },
              ],
            },
          }),
        },
        customers: { useQuery: mocks.customers },
        portalQueue: { useQuery: mocks.queue },
        portalLink: { useMutation: () => ({ mutateAsync: mocks.mint, isPending: false }) },
        portalDecide: mutation,
        portalConfirmPayment: mutation,
      },
    },
  };
});

const match = { id: 'later', displayName: 'Example Customer', phoneLast4: '9876' };
beforeEach(() => {
  queue.canSendCodes = false;
  mocks.queue.mockReset().mockReturnValue({ data: queue });
  mocks.mint.mockReset().mockResolvedValue({ path: '/portal/example' });
  mocks.customers.mockReset().mockImplementation(({ query }) => ({
    data: query === 'Example' || query === '9876' ? [match] : [],
    isFetching: false,
  }));
});

it('warns staff before link creation only when their pharmacy cannot deliver codes', () => {
  const view = render(<CustomerPortalPanel />);
  const warning = 'Codes cannot be sent yet: set up WhatsApp first';
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Create app link' })).toBeVisible();
  queue.canSendCodes = true;
  view.rerender(<CustomerPortalPanel />);
  expect(screen.queryByText(warning)).toBeNull();
});

async function selectCustomer(term: string) {
  const input = screen.getByRole('combobox', { name: 'Customer' });
  input.focus();
  fireEvent.change(input, { target: { value: term } });
  await screen.findByRole('option', { name: 'Example Customer · •••• 9876' });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(screen.getByRole('button', { name: 'Create app link' })).toBeEnabled();
  return input;
}

it('uses bounded name and phone searches and requires an explicit choice before sharing', async () => {
  render(<CustomerPortalPanel />);
  expect(mocks.customers).toHaveBeenCalledWith({ query: '' }, { retry: false });
  const input = await selectCustomer(' Example ');
  expect(mocks.customers).toHaveBeenCalledWith({ query: 'Example' }, { retry: false });
  expect(mocks.mint).not.toHaveBeenCalled();
  const create = screen.getByRole('button', { name: 'Create app link' });
  fireEvent.click(create);
  expect(mocks.mint).toHaveBeenCalledWith({ branchId: 'fixture', customerId: 'later' });
  expect(await screen.findByRole('button', { name: 'Copy link' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Share on WhatsApp' })).toBeVisible();

  // The same customer still matches. A new search must nevertheless clear the old choice.
  fireEvent.change(input, { target: { value: '9876' } });
  expect(mocks.customers).toHaveBeenCalledWith({ query: '9876' }, { retry: false });
  expect(create).toBeDisabled();
  expect(screen.queryByText(/portal\/example/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Share on WhatsApp' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
});

it('ignores a late link even when the customer is selected again', async () => {
  const pending = Promise.withResolvers<{ path: string }>();
  mocks.mint.mockReturnValueOnce(pending.promise);
  render(<CustomerPortalPanel />);
  await selectCustomer('Example');
  fireEvent.click(screen.getByRole('button', { name: 'Create app link' }));
  await selectCustomer('9876');
  await act(async () => pending.resolve({ path: '/portal/old' }));
  expect(screen.queryByText(/portal\/old/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Share on WhatsApp' })).toBeNull();
});

it('drops a pending link error and clears the recipient when the branch changes', async () => {
  const pending = Promise.withResolvers<{ path: string }>();
  mocks.mint.mockReturnValueOnce(pending.promise);
  render(<CustomerPortalPanel />);
  await selectCustomer('Example');
  const create = screen.getByRole('button', { name: 'Create app link' });
  fireEvent.click(create);
  fireEvent.change(selectFieldControl(screen.getByRole('combobox', { name: 'Branch' })), {
    target: { value: 'other' },
  });
  await act(async () => pending.reject(new Error('PHONE_REQUIRED')));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(create).toBeDisabled();
});

it('keeps stale matches unavailable while searching and hides the panel on refusal', () => {
  mocks.customers.mockReturnValue({ data: [match], isFetching: true });
  const view = render(<CustomerPortalPanel />);
  expect(screen.getByRole('listbox', { name: 'Customer' })).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByRole('option', { name: /Example Customer/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Create app link' })).toBeDisabled();
  mocks.queue.mockReturnValue({ error: { data: { code: 'FORBIDDEN' } } });
  view.rerender(<CustomerPortalPanel />);
  expect(screen.queryByRole('combobox', { name: 'Customer' })).toBeNull();
});
