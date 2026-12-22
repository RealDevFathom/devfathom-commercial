import { fireEvent, render, screen } from '@testing-library/react';
import { it, expect, vi } from 'vitest';
import { RefusedReceipts } from './counter-computers';

const fixtures = vi.hoisted(() => ({ required: true, resolve: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyOffline: {
      matchingUnpaidSales: {
        useQuery: () => ({
          data: {
            rows: [
              { id: 'sale-selected', item: 'Test tablets', lineCount: 1, createdAt: new Date() },
            ],
            amountMinor: 130,
            currency: 'PKR',
          },
        }),
      },
      resolveCash: { useMutation: () => ({ mutateAsync: fixtures.resolve }) },
      reconnectLimit: { useQuery: () => ({ data: { canChange: false } }) },
      refusedReceipts: {
        useQuery: () => ({
          data: {
            rows: [
              {
                id: 'receipt',
                device: { name: 'Front counter' },
                kind: 'REJECTED',
                cashState: 'held',
                reason: 'Stock short',
                receiptNumber: 101,
                createdAt: new Date(),
              },
            ],
          },
        }),
      },
    },
    approvalAuthenticator: {
      mode: { useQuery: () => ({ data: { required: fixtures.required } }) },
    },
  },
}));
it.each([
  [true, 'Your authenticator code'],
  [false, 'Your PIN'],
] as const)('labels the required credential for mode %s', (required, label) => {
  fixtures.required = required;
  render(<RefusedReceipts branchId="branch" />);
  expect(screen.getByLabelText(label)).toHaveAttribute('type', 'password');
});

it('submits the selected matching sale with the supervisor approval', () => {
  fixtures.required = false;
  const { container } = render(<RefusedReceipts branchId="branch" />);
  const picker = container.querySelector('select[name="saleId"]')!;
  expect(picker).toHaveTextContent('Test tablets');
  expect(picker).toHaveTextContent('PKR 1.30');
  fireEvent.change(picker, { target: { value: 'sale-selected' } });
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: 'Printed receipt verified' },
  });
  fireEvent.change(screen.getByLabelText('Your PIN'), { target: { value: '2651' } });
  fireEvent.submit(container.querySelector('form')!);
  expect(fixtures.resolve).toHaveBeenCalledWith({
    branchId: 'branch',
    eventId: 'receipt',
    outcome: 'REBOOK',
    saleId: 'sale-selected',
    reason: 'Printed receipt verified',
    managerPin: '2651',
  });
});
