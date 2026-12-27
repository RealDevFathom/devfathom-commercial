import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  customerOrderingErrorMessage,
  OrderCard,
  PharmacyCustomerOrderingConsole,
} from './customer-ordering-console';

vi.mock('@/components/entitlements-provider', () => ({
  useWorkspaceTimeZone: () => 'UTC',
}));
vi.mock('./delivery-evidence-form', () => ({ DeliveryEvidenceForm: () => null }));

function renderCard(overrides: Record<string, unknown>, staff = true) {
  const order = {
    id: 'order-12345678',
    branchId: 'branch-1',
    branch: { name: 'Main branch' },
    customer: { displayName: 'Customer' },
    status: 'READY_FOR_COLLECTION',
    fulfillment: 'COLLECT',
    counterSaleId: null,
    runner: null,
    lines: [],
    events: [],
    deliveryEvidence: [],
    reservationExpiresAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
  return render(
    <OrderCard
      order={order as never}
      staff={staff}
      runnerUserId=""
      onRunnerChange={() => {}}
      onAction={() => {}}
      pending={null}
      runners={[]}
      currency="PKR"
    />
  );
}

describe('customer-ordering console messages', () => {
  it('DEV-631: explains a checkout refused because the business day is closed', () => {
    const message = customerOrderingErrorMessage({ message: 'DAY_CLOSED' });
    expect(message).not.toBe('DAY_CLOSED');
    expect(message).toContain("Today's business day is closed");
    expect(message).toContain('The owner or a manager can reopen today for trading on Day close');
  });

  it('keeps an unmapped server message as it is', () => {
    expect(customerOrderingErrorMessage({ message: 'Something else' })).toBe('Something else');
    expect(customerOrderingErrorMessage({ message: 'NEW_UNMAPPED_CODE' })).toBe(
      'That could not be done. Nothing was changed. Try again.'
    );
    for (const code of [
      'CUSTOMER_ACCOUNT_REQUIRED',
      'CUSTOMER_NOT_FOUND',
      'STAFF_ACCESS_REQUIRED',
      'ITEM_NOT_ORDERABLE',
      'INSUFFICIENT_STOCK',
      'QUOTE_CHANGED',
      'QUOTE_QUANTITY_UNAVAILABLE',
      'INVALID_FULFILLMENT',
      'INVALID_STATE',
      'ORDER_NOT_FOUND',
      'RUNNER_REQUIRED',
      'SALE_NOT_COMPLETED',
      'RESERVATION_UNAVAILABLE',
      'INVALID_DELIVERY_DISTANCE',
      'REQUEST_KEY_CONFLICT',
      'DAY_CLOSED',
    ]) {
      const text = customerOrderingErrorMessage({ message: code });
      expect(text).not.toBe(code);
      expect(text).not.toMatch(/^[A-Z_]+$/);
      expect(text).not.toBe('That could not be done. Nothing was changed. Try again.');
    }
  });
});

const mocks = vi.hoisted(() => ({
  place: vi.fn(),
  branches: vi.fn(),
  linkedCustomer: vi.fn(),
  catalog: vi.fn(),
  customers: vi.fn(),
  refetchCustomers: vi.fn(),
  invalidateCatalog: vi.fn(),
  invalidate: vi.fn(),
  queue: vi.fn(),
  transition: vi.fn(),
}));
vi.mock('@/lib/trpc', () => {
  const empty = { useQuery: () => ({ data: [] }) };
  const denied = { isError: true, error: { data: { code: 'FORBIDDEN' } } };
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn() }) };
  return {
    trpc: {
      pharmacySales: { refundAccess: empty },
      approvalAuthenticator: { mode: { useQuery: () => ({ data: { required: false } }) } },
      pharmacyOrdering: {
        deliveryCommand: mutation,
        branches: {
          useQuery: () => ({
            isSuccess: true,
            data: {
              branches: mocks.branches() ?? [{ id: 'main', name: 'Main' }],
              customer: mocks.linkedCustomer(),
            },
          }),
        },
        catalog: { useQuery: (input: unknown) => ({ data: mocks.catalog(input) }) },
        mine: empty,
        shopQueue: { useQuery: () => ({ data: { requests: [], canReview: false } }) },
        staffQueue: { useQuery: () => mocks.queue() ?? denied },
        customers: {
          useQuery: (input: unknown) => ({
            refetch: mocks.refetchCustomers,
            ...(mocks.customers(input) ?? denied),
          }),
        },
        runners: empty,
        place: { useMutation: () => ({ mutateAsync: mocks.place }) },
        cancelMine: mutation,
        transition: { useMutation: () => ({ mutateAsync: mocks.transition }) },
        startCheckout: mutation,
        complete: mutation,
      },
      useUtils: () => ({
        pharmacyOrdering: {
          mine: { invalidate: mocks.invalidate },
          staffQueue: { invalidate: mocks.invalidate },
          catalog: { invalidate: mocks.invalidateCatalog },
        },
      }),
    },
  };
});

describe('order placement', () => {
  const strip = {
    medicineId: 'item',
    presentationId: 'presentation',
    packLevelId: 'pack',
    productName: 'Synthetic OTC',
    presentation: 'Tablet',
    packLabel: 'Strip',
    availablePacks: 5,
    unitsPerPack: 10,
    unitPriceMinor: 2000,
  };
  const conflict = Object.assign(new Error('REQUEST_KEY_CONFLICT'), { data: { code: 'CONFLICT' } });
  beforeEach(() => {
    mocks.linkedCustomer.mockReturnValue({ id: 'customer' });
    mocks.catalog.mockReturnValue([strip]);
    mocks.invalidateCatalog.mockReset();
    mocks.place.mockReset().mockRejectedValue(conflict);
  });
  afterEach(() => {
    mocks.branches.mockReset();
    mocks.catalog.mockReset();
    mocks.customers.mockReset();
    mocks.refetchCustomers.mockReset();
    mocks.queue.mockReset();
  });

  async function submit() {
    fireEvent.click(screen.getByRole('button', { name: 'Place order' }));
    await screen.findByText(/Check My orders/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Place order' })).toBeEnabled());
  }

  it('clears the basket and uses the remaining branch when the default branch disappears', async () => {
    const main = { id: 'main', name: 'Main' };
    const second = { id: 'second', name: 'Second' };
    mocks.branches.mockReturnValue([main, second]);
    const secondQuote = { unitsPerPack: 8, unitPriceMinor: 1650 };
    mocks.catalog.mockImplementation(({ branchId }) =>
      branchId === 'second' ? [{ ...strip, ...secondQuote }] : [strip]
    );
    mocks.place.mockResolvedValueOnce({});
    const { rerender } = render(<PharmacyCustomerOrderingConsole />);
    const branch = () => screen.getByRole('combobox', { name: 'Fulfilling branch' });
    expect(branch()).toHaveTextContent('Main');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('listitem')).toHaveTextContent('PKR 20.00 per pack');

    mocks.branches.mockReturnValue([second]);
    rerender(<PharmacyCustomerOrderingConsole />);
    expect(branch()).toHaveTextContent('Second');
    expect(mocks.catalog).toHaveBeenLastCalledWith({ branchId: 'second', search: '' });
    expect(screen.getByText(/branch is no longer available.*cleared your basket/i)).toBeVisible();
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.getByRole('button', { name: 'Place order' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Place order' }));
    expect(await screen.findByText(/Order proposed and branch stock reserved/)).toBeVisible();
    expect(mocks.place).toHaveBeenCalledTimes(1);
    expect(mocks.place.mock.calls[0]![0]).toMatchObject({
      branchId: 'second',
      lines: [{ quantity: 1, quotedPack: secondQuote }],
    });
  });

  it('sends the original quote for each pack even if the catalog changes before submission', async () => {
    const box = {
      ...strip,
      packLevelId: 'box',
      packLabel: 'Box',
      unitsPerPack: 30,
      unitPriceMinor: 5750,
    };
    mocks.catalog.mockReturnValue([strip, box]);
    const { rerender } = render(<PharmacyCustomerOrderingConsole />);
    const [addStrip, addBox] = screen.getAllByRole('button', { name: 'Add' });
    fireEvent.click(addStrip!);
    fireEvent.click(addBox!);
    fireEvent.click(addBox!);
    mocks.catalog.mockReturnValue([
      { ...strip, unitsPerPack: 12 },
      { ...box, unitPriceMinor: 5800 },
    ]);
    rerender(<PharmacyCustomerOrderingConsole />);
    expect(addStrip).toBeDisabled();
    expect(addBox).toBeDisabled();

    await submit();
    expect(mocks.place.mock.calls[0]![0].lines).toEqual([
      {
        medicineId: 'item',
        presentationId: 'presentation',
        packLevelId: 'pack',
        saleUnit: 'PACK',
        quantity: 1,
        quotedPack: { unitsPerPack: 10, unitPriceMinor: 2000 },
      },
      {
        medicineId: 'item',
        presentationId: 'presentation',
        packLevelId: 'box',
        saleUnit: 'PACK',
        quantity: 2,
        quotedPack: { unitsPerPack: 30, unitPriceMinor: 5750 },
      },
    ]);
  });

  it('keeps the basket and delivery details until the customer accepts a refreshed pack quote', async () => {
    const updatedQuote = { unitsPerPack: 12, unitPriceMinor: 2450 };
    mocks.place.mockRejectedValueOnce(new Error('QUOTE_CHANGED')).mockResolvedValueOnce({});
    mocks.invalidateCatalog.mockImplementationOnce(() => {
      mocks.catalog.mockReturnValue([{ ...strip, ...updatedQuote }]);
    });
    render(<PharmacyCustomerOrderingConsole />);
    const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const place = screen.getByRole('button', { name: 'Place order' });
    const catalog = within(screen.getByRole('article'));
    expect(catalog.getByText(/10 units per pack/)).toBeVisible();
    expect(catalog.getByText('PKR 20.00 per pack')).toBeVisible();
    add();
    add();
    fireEvent.click(screen.getByRole('button', { name: 'Deliver' }));
    fireEvent.change(screen.getByLabelText('Delivery address'), {
      target: { value: '12 Main Road' },
    });
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Lahore' } });
    fireEvent.click(place);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveFocus();
    expect(alert).toHaveTextContent(/pack size or price changed/i);
    expect(alert).toHaveTextContent(/no order was placed/i);
    expect(alert).toHaveTextContent(/remove.*add.*again/i);
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith({ branchId: 'main' });
    expect(await catalog.findByText(/12 units per pack/)).toBeVisible();
    expect(catalog.getByText('PKR 24.50 per pack')).toBeVisible();
    expect(catalog.getByRole('button', { name: 'Add' })).toBeDisabled();
    expect(screen.getByLabelText('Delivery address')).toHaveValue('12 Main Road');
    expect(screen.getByLabelText('City')).toHaveValue('Lahore');
    const basketLine = within(screen.getByRole('listitem'));
    expect(basketLine.getByText(/2 × Strip/)).toBeVisible();
    expect(basketLine.getByText(/10 units per pack/)).toBeVisible();
    expect(basketLine.getByText(/PKR 20\.00 per pack/)).toBeVisible();
    expect(screen.getByText('PKR 40.00')).toBeVisible();

    fireEvent.click(basketLine.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(catalog.getByRole('button', { name: 'Add' })).toBeEnabled();
    add();
    add();
    expect(screen.getByText('PKR 49.00')).toBeVisible();
    fireEvent.click(place);
    expect(await screen.findByText(/Order proposed and branch stock reserved/)).toBeVisible();
    expect(mocks.place).toHaveBeenCalledTimes(2);
    const [first, retry] = mocks.place.mock.calls.map(([input]) => input);
    expect(first.lines[0].quotedPack).toEqual({ unitsPerPack: 10, unitPriceMinor: 2000 });
    expect(retry).toEqual({
      ...first,
      lines: [{ ...first.lines[0], quotedPack: updatedQuote }],
      clientRequestKey: expect.any(String),
    });
    expect(retry.clientRequestKey).not.toBe(first.clientRequestKey);
  });

  const customer = {
    id: 'linked-customer',
    displayName: 'Synthetic customer',
    phoneLast4: '8745',
  };
  const other = { id: 'other', displayName: 'Synthetic alternative' };
  const matches = { isSuccess: true, data: [customer, other] };

  function fillDelivery() {
    fireEvent.click(screen.getByRole('button', { name: 'Deliver' }));
    fireEvent.change(screen.getByLabelText('Delivery address'), { target: { value: '12 Road' } });
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Lahore' } });
    fireEvent.change(screen.getByLabelText('Delivery instructions'), { target: { value: 'Ring' } });
  }

  function expectEmptyDelivery() {
    for (const label of ['Delivery address', 'City', 'Delivery instructions']) {
      expect(screen.getByLabelText(label)).toHaveValue('');
    }
  }

  function staffBasket() {
    mocks.queue.mockReturnValue({ isSuccess: true, data: [] });
    mocks.customers.mockReturnValue(matches);
    const { rerender } = render(<PharmacyCustomerOrderingConsole />);
    const search = screen.getByRole('combobox', { name: 'Ordering for customer' });
    fireEvent.input(search, { target: { value: 'Syn' }, inputType: 'insertText' });
    fireEvent.click(screen.getByRole('option', { name: /Synthetic customer/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const place = screen.getByRole('button', { name: 'Place order' });
    expect(place).toBeEnabled();
    return { search, place, refresh: () => rerender(<PharmacyCustomerOrderingConsole />) };
  }

  it('keeps the staff customer through a quote refresh and requires a new choice after success', async () => {
    const updatedQuote = { unitsPerPack: 12, unitPriceMinor: 2450 };
    mocks.queue.mockReturnValue({ isSuccess: true, data: [] });
    mocks.customers.mockImplementation(({ query }) => ({
      isSuccess: true,
      data: query === '8745' || query === '874' || !query ? [customer] : [],
    }));
    mocks.place.mockRejectedValueOnce(new Error('QUOTE_CHANGED')).mockResolvedValueOnce({});
    mocks.invalidateCatalog.mockImplementationOnce(() => {
      mocks.catalog.mockReturnValue([{ ...strip, ...updatedQuote }]);
    });
    render(<PharmacyCustomerOrderingConsole />);
    const search = screen.getByRole('combobox', { name: 'Ordering for customer' });
    const place = screen.getByRole('button', { name: 'Place order' });
    const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.input(search, { target: { value: '8745' }, inputType: 'insertText' });
    fireEvent.click(await screen.findByRole('option', { name: 'Synthetic customer · •••• 8745' }));
    add();
    fireEvent.click(place);

    expect(await screen.findByRole('alert')).toHaveTextContent(/pack size or price changed/i);
    expect(mocks.place.mock.calls[0]![0]).toMatchObject({
      branchId: 'main',
      customerId: customer.id,
      lines: [{ quotedPack: { unitsPerPack: 10, unitPriceMinor: 2000 } }],
    });
    await screen.findByText(/12 units per pack/);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    add();
    fireEvent.click(place);
    expect(await screen.findByText(/Order proposed and branch stock reserved/)).toBeVisible();
    expect(mocks.place.mock.calls[1]![0]).toMatchObject({
      branchId: 'main',
      customerId: customer.id,
      lines: [{ quotedPack: updatedQuote }],
    });

    // A fresh basket must require a new selection even if the same customer still matches.
    fireEvent.focus(search);
    expect(screen.getByText(/Order proposed and branch stock reserved/)).toBeVisible();
    add();
    expect(screen.queryByText(/Order proposed and branch stock reserved/)).toBeNull();
    expect(place).toBeDisabled();
    fireEvent.click(place);
    expect(mocks.place).toHaveBeenCalledTimes(2);
    expect(search).toHaveValue('');
    expect(mocks.customers).toHaveBeenLastCalledWith({ query: '' });
    fireEvent.input(search, { target: { value: '8745' }, inputType: 'insertText' });
    fireEvent.click(screen.getByRole('option', { name: /Synthetic customer/ }));
    expect(place).toBeEnabled();
    fireEvent.input(search, { target: { value: '874' }, inputType: 'deleteContentBackward' });
    expect(mocks.customers).toHaveBeenLastCalledWith({ query: '874' });
    expect(screen.getByRole('option', { name: 'Synthetic customer · •••• 8745' })).toBeVisible();
    expect(place).toBeDisabled();
  });

  it('locks the staff draft during placement, preserves it on failure and clears it on success', async () => {
    const { place, search } = staffBasket();
    fillDelivery();
    fireEvent.click(place);
    expect(search).toBeDisabled();
    expect(screen.getByLabelText('Delivery address')).toBeDisabled();
    await screen.findByText(/Check My orders/);
    expect(search).toBeEnabled();
    expect(screen.getByLabelText('Delivery instructions')).toHaveValue('Ring');
    mocks.place.mockResolvedValueOnce({});
    fireEvent.click(place);
    await screen.findByText(/Order proposed and branch stock reserved/);
    expect(mocks.place.mock.calls[1]![0]).toEqual(mocks.place.mock.calls[0]![0]);
    expectEmptyDelivery();

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.input(search, { target: { value: 'alternative' }, inputType: 'insertText' });
    fireEvent.click(screen.getByRole('option', { name: /Synthetic alternative/ }));
    expect(place).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Delivery address'), { target: { value: '44 Lane' } });
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Karachi' } });
    await submit();
    const payload = mocks.place.mock.calls[2]![0];
    expect(payload).toMatchObject({
      customerId: other.id,
      addressLine: '44 Lane',
      city: 'Karachi',
    });
    expect(payload).not.toHaveProperty('deliveryInstructions');
  });

  it('clears hidden delivery details on direct customer switch and on editing a matching search', () => {
    const { place, search } = staffBasket();
    fillDelivery();
    fireEvent.click(screen.getByRole('button', { name: 'Collect' }));
    fireEvent.click(screen.getByRole('option', { name: /Synthetic alternative/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Deliver' }));
    expectEmptyDelivery();
    expect(place).toBeDisabled();
    fillDelivery();
    fireEvent.input(search, { target: { value: 'Sy' }, inputType: 'deleteContentBackward' });
    expect(mocks.customers).toHaveBeenLastCalledWith({ query: 'Sy' });
    expectEmptyDelivery();
    fireEvent.click(screen.getByRole('button', { name: 'Collect' }));
    expect(place).toBeDisabled();
  });

  it('discards the staff recipient and delivery details when the branch is replaced', () => {
    const { search, refresh, place } = staffBasket();
    fillDelivery();
    mocks.branches.mockReturnValue([{ id: 'second', name: 'Second' }]);
    refresh();
    expect(search).toHaveValue('');
    expectEmptyDelivery();
    fireEvent.click(screen.getByRole('button', { name: 'Collect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(place).toBeDisabled();
  });

  it.each(['isFetching', 'isPending', 'isPlaceholderData', 'isError'])(
    'blocks a cached staff customer during %s and preserves a confirmed same-customer draft',
    (flag) => {
      const { refresh, place } = staffBasket();
      fillDelivery();
      mocks.customers.mockReturnValue({ ...matches, [flag]: true });
      refresh();
      expect(place).toBeDisabled();
      fireEvent.click(place);
      expect(mocks.place).not.toHaveBeenCalled();
      if (flag === 'isError') {
        expect(screen.getByRole('alert')).toHaveTextContent(/Customers could not be loaded/);
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(mocks.refetchCustomers).toHaveBeenCalled();
      }
      mocks.customers.mockReturnValue(matches);
      refresh();
      expect(place).toBeEnabled();
      expect(screen.getByLabelText('Delivery instructions')).toHaveValue('Ring');
    }
  );

  it('forgets a customer removed from current matches even if the ID later reappears', () => {
    const { refresh, place } = staffBasket();
    fillDelivery();
    mocks.customers.mockReturnValue({ isSuccess: true, data: [other] });
    refresh();
    expect(place).toBeDisabled();
    expectEmptyDelivery();
    mocks.customers.mockReturnValue(matches);
    refresh();
    fireEvent.click(screen.getByRole('button', { name: 'Collect' }));
    expect(place).toBeDisabled();
  });

  it('rechecks an aged customer result before placement', async () => {
    const { refresh } = staffBasket();
    mocks.customers.mockReturnValue({ ...matches, isStale: true });
    mocks.refetchCustomers.mockResolvedValue({ isSuccess: true, data: [other, customer] });
    refresh();
    await submit();
    expect(mocks.refetchCustomers).toHaveBeenCalledTimes(1);
    expect(mocks.place.mock.calls[0]![0]).toMatchObject({ customerId: customer.id });
  });

  it('rejects an aged selection missing from the refreshed lookup', async () => {
    const { refresh, place } = staffBasket();
    mocks.customers.mockReturnValue({ ...matches, isStale: true });
    mocks.refetchCustomers.mockImplementation(async () => {
      const result = { isSuccess: true, data: [other] };
      mocks.customers.mockReturnValue(result);
      return result;
    });
    refresh();
    await act(async () => {
      fireEvent.click(place);
    });
    expect(mocks.refetchCustomers).toHaveBeenCalledTimes(1);
    expect(place).toBeDisabled();
    expect(mocks.place).not.toHaveBeenCalled();
  });

  it('abandons a pending customer check if the branch is replaced before it finishes', async () => {
    const { refresh, place } = staffBasket();
    mocks.customers.mockReturnValue({ ...matches, isStale: true });
    let finish!: (result: typeof matches) => void;
    mocks.refetchCustomers.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    refresh();
    fireEvent.click(place);
    expect(mocks.refetchCustomers).toHaveBeenCalledTimes(1);
    mocks.branches.mockReturnValue([{ id: 'second', name: 'Second' }]);
    refresh();
    await act(async () => finish(matches));
    expect(mocks.place).not.toHaveBeenCalled();
  });

  it('never submits the linked self during a staff role lookup, failure or revocation', () => {
    const { refresh, place } = staffBasket();
    fillDelivery();
    for (const state of [
      { isPending: true },
      { isError: true, error: { data: { code: 'INTERNAL_SERVER_ERROR' } } },
      { isError: true, error: { data: { code: 'FORBIDDEN' } } },
    ]) {
      mocks.queue.mockReturnValue(state);
      refresh();
      expect(place).toBeDisabled();
      fireEvent.click(place);
    }
    mocks.customers.mockReturnValue(undefined);
    refresh();
    expectEmptyDelivery();
    expect(place).toBeDisabled();
    expect(mocks.place).not.toHaveBeenCalled();
  });

  it.each(['staff', 'replacement', 'unlinked'])(
    'clears the hidden self delivery draft on %s',
    (change) => {
      const { rerender } = render(<PharmacyCustomerOrderingConsole />);
      fillDelivery();
      fireEvent.click(screen.getByRole('button', { name: 'Collect' }));
      if (change === 'staff') {
        mocks.queue.mockReturnValue({ isSuccess: true, data: [] });
        mocks.customers.mockReturnValue(matches);
      } else {
        mocks.linkedCustomer.mockReturnValue(change === 'replacement' ? other : null);
      }
      rerender(<PharmacyCustomerOrderingConsole />);
      if (change === 'staff')
        fireEvent.click(screen.getByRole('option', { name: /Synthetic alternative/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Deliver' }));
      expectEmptyDelivery();
    }
  );

  it('drops delivery details on confirmed customer access loss even with a cached staff queue', () => {
    const { refresh, place } = staffBasket();
    fillDelivery();
    mocks.customers.mockReturnValue(undefined);
    refresh();
    expectEmptyDelivery();
    mocks.customers.mockReturnValue(matches);
    refresh();
    fireEvent.click(screen.getByRole('button', { name: 'Collect' }));
    expect(place).toBeDisabled();
  });

  it('lets a linked customer retry a failed access check without losing the draft', async () => {
    mocks.customers.mockReturnValue({
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    });
    const { rerender } = render(<PharmacyCustomerOrderingConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fillDelivery();
    expect(screen.getByRole('button', { name: 'Place order' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.refetchCustomers).toHaveBeenCalledTimes(1);
    mocks.customers.mockReturnValue(undefined);
    rerender(<PharmacyCustomerOrderingConsole />);
    await submit();
    expect(mocks.place.mock.calls[0]![0]).toMatchObject({ deliveryInstructions: 'Ring' });
  });

  it('allows a linked customer to order without a staff recipient only once staff access is resolved', async () => {
    mocks.queue.mockReturnValue({ isPending: true });
    const { rerender } = render(<PharmacyCustomerOrderingConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const place = screen.getByRole('button', { name: 'Place order' });
    expect(place).toBeDisabled();
    mocks.queue.mockReturnValue(undefined);
    rerender(<PharmacyCustomerOrderingConsole />);
    await submit();
    expect(mocks.place.mock.calls[0]![0]).not.toHaveProperty('customerId');
  });

  it('suggests fewer packs and keeps the requested quantity if the quote cannot cover it', async () => {
    mocks.place.mockRejectedValueOnce(new Error('QUOTE_QUANTITY_UNAVAILABLE'));
    render(<PharmacyCustomerOrderingConsole />);
    const add = screen.getByRole('button', { name: 'Add' });
    fireEvent.click(add);
    fireEvent.click(add);
    fireEvent.click(screen.getByRole('button', { name: 'Place order' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/fewer packs/i);
    expect(alert).toHaveFocus();
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith({ branchId: 'main' });
    expect(screen.getByRole('listitem')).toHaveTextContent('2 × Strip');
  });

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
    expect(second.clientRequestKey).not.toBe(first.clientRequestKey);
  });
});

describe('prescription at order acceptance', () => {
  afterEach(() => {
    mocks.queue.mockReset();
    mocks.transition.mockReset();
  });

  it('requires a separate reason on each proposal and sends it only for the chosen order', async () => {
    mocks.queue.mockReturnValue({
      isSuccess: true,
      data: ['one', 'two'].map((id) => ({
        id,
        branchId: 'main',
        branch: { name: 'Main' },
        customer: { displayName: 'Synthetic customer' },
        fulfillment: 'COLLECT',
        status: 'PROPOSED',
        lines: [],
        events: [],
        deliveryEvidence: [],
        counterSaleId: null,
      })),
    });
    render(<PharmacyCustomerOrderingConsole />);
    const reasons = screen.getAllByRole('textbox', {
      name: /Reason for accepting without a prescription/,
    });
    const accept = screen.getAllByRole('button', { name: 'Accept proposal' });
    expect(reasons).toHaveLength(2);
    expect(accept[0]).toBeDisabled();
    fireEvent.change(reasons[0]!, { target: { value: ' ... ' } });
    fireEvent.blur(reasons[0]!);
    expect(reasons[0]).toHaveAttribute('aria-invalid', 'true');
    expect(accept[0]).toBeDisabled();
    fireEvent.change(reasons[0]!, { target: { value: '  OTC items only  ' } });
    expect(accept[0]).toBeEnabled();
    expect(accept[1]).toBeDisabled();
    expect(reasons[1]).toHaveValue('');
    fireEvent.click(accept[0]!);
    await waitFor(() =>
      expect(mocks.transition).toHaveBeenCalledExactlyOnceWith({
        branchId: 'main',
        orderId: 'one',
        action: 'accept',
        missingPrescriptionReason: 'OTC items only',
      })
    );
  });

  it('shows the saved reason only in staff tracking', () => {
    const order = {
      status: 'ACCEPTED',
      events: [
        {
          id: 'accepted',
          kind: 'ACCEPTED',
          occurredAt: new Date(),
          detail: { missingPrescriptionReason: 'OTC items only' },
        },
      ],
    };
    const staff = renderCard(order);
    expect(screen.getByText(/OTC items only/)).toBeVisible();
    staff.unmount();
    renderCard(order, false);
    expect(screen.queryByText(/OTC items only/)).toBeNull();
  });
});

describe('ready collection orders', () => {
  afterEach(() => mocks.queue.mockReset());
  it('asks for a reason and submits Not collected without delivery actions', async () => {
    mocks.queue.mockReturnValue({
      isSuccess: true,
      data: [
        {
          id: 'collection-id',
          branchId: 'main',
          branch: { name: 'Main' },
          customer: { displayName: 'Synthetic customer' },
          fulfillment: 'COLLECT',
          status: 'READY_FOR_COLLECTION',
          lines: [],
          events: [],
          deliveryEvidence: [],
          counterSaleId: null,
        },
      ],
    });
    render(<PharmacyCustomerOrderingConsole />);
    expect(screen.queryByText('Delivery custody and reconciliation')).toBeNull();
    const close = screen.getByRole('button', { name: 'Not collected' });
    expect(close).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason for non-collection'), {
      target: { value: 'Pickup window ended' },
    });
    fireEvent.click(close);
    await waitFor(() =>
      expect(mocks.transition).toHaveBeenCalledWith({
        branchId: 'main',
        orderId: 'collection-id',
        action: 'notCollected',
        reason: 'Pickup window ended',
      })
    );
  });
  it('explains a stale runner or an action for another fulfilment method', () => {
    expect(customerOrderingErrorMessage({ message: 'RUNNER_REQUIRED' })).toBe(
      'This person cannot deliver for this branch'
    );
    expect(customerOrderingErrorMessage({ message: 'INVALID_FULFILLMENT' })).toMatch(
      /collection|delivery/i
    );
  });
});

describe('ready order past its original reservation deadline', () => {
  it('offers Cancel and labels the date as the original deadline while no sale is linked', () => {
    renderCard({});
    expect(screen.getByText(/Original reservation deadline/)).toBeTruthy();
    expect(screen.queryByText(/Reservation expires/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Expire if due' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start counter sale' })).toBeTruthy();
  });

  it('hides Cancel and Expire once a counter sale is linked', () => {
    renderCard({ counterSaleId: 'sale-1' });
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Expire if due' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Complete order' })).toBeTruthy();
  });

  it('keeps the plain wording and Cancel for an order still being prepared', () => {
    renderCard({ status: 'PACKING' });
    expect(screen.getByText(/Reservation expires/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('offers no Cancel for an order already out for delivery', () => {
    renderCard({ status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVER', addressLine: 'x', city: 'y' });
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });
});
