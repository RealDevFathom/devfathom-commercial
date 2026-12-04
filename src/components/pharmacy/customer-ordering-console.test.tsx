import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  customerOrderingErrorMessage,
  PharmacyCustomerOrderingConsole,
} from './customer-ordering-console';

describe('customer-ordering console messages', () => {
  it('DEV-631: explains a checkout refused because the business day is closed', () => {
    const message = customerOrderingErrorMessage({ message: 'DAY_CLOSED' });
    expect(message).not.toBe('DAY_CLOSED');
    expect(message).toContain("Today's business day is closed");
    expect(message).toContain('The owner or a manager can reopen today for trading on Day close');
  });

  it('keeps an unmapped server message as it is', () => {
    expect(customerOrderingErrorMessage({ message: 'Something else' })).toBe('Something else');
  });
});

const mocks = vi.hoisted(() => ({ place: vi.fn(), invalidate: vi.fn() }));
vi.mock('@/lib/trpc', () => {
  const empty = { useQuery: () => ({ data: [] }) };
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) };
  return {
    trpc: {
      pharmacyOrdering: {
        branches: {
          useQuery: () => ({
            data: { branches: [{ id: 'main', name: 'Main' }], customer: { id: 'customer' } },
          }),
        },
        catalog: {
          useQuery: () => ({
            data: [
              {
                medicineId: 'item',
                presentationId: 'presentation',
                packLevelId: 'pack',
                productName: 'Synthetic OTC',
                presentation: 'Tablet',
                packLabel: 'Strip',
                availablePacks: 5,
                unitPriceMinor: 2000,
              },
            ],
          }),
        },
        mine: empty,
        staffQueue: empty,
        customers: empty,
        runners: empty,
        place: { useMutation: () => ({ mutateAsync: mocks.place }) },
        cancelMine: mutation,
        transition: mutation,
        startCheckout: mutation,
        complete: mutation,
      },
      useUtils: () => ({
        pharmacyOrdering: {
          mine: { invalidate: mocks.invalidate },
          staffQueue: { invalidate: mocks.invalidate },
          catalog: { invalidate: mocks.invalidate },
        },
      }),
    },
  };
});

describe('order placement key after a conflict', () => {
  const conflict = Object.assign(new Error('IDEMPOTENCY_CONFLICT'), { data: { code: 'CONFLICT' } });
  beforeEach(() => {
    mocks.place.mockReset().mockRejectedValue(conflict);
  });

  async function submit() {
    fireEvent.click(screen.getByRole('button', { name: 'Place order' }));
    await screen.findByText(/Check My orders/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Place order' })).toBeEnabled());
  }

  it('reuses the key for a pure retry, even after a conflict', async () => {
    render(<PharmacyCustomerOrderingConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await submit();
    await submit();
    expect(mocks.place).toHaveBeenCalledTimes(2);
    expect(mocks.place.mock.calls[1]![0]).toEqual(mocks.place.mock.calls[0]![0]);
  });

  it('uses a new key for an edited order after a conflict', async () => {
    render(<PharmacyCustomerOrderingConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await submit();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await submit();
    expect(mocks.place).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.place.mock.calls.map(([input]) => input);
    expect(second.lines[0].quantity).toBe(2);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });
});
