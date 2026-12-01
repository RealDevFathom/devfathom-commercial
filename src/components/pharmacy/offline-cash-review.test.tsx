import { render, screen } from '@testing-library/react';
import { it, expect, vi } from 'vitest';
import { RefusedReceipts } from './counter-computers';

const fixtures = vi.hoisted(() => ({ required: true, resolve: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyOffline: {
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
