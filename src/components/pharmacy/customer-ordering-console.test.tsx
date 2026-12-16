import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

function renderCard(overrides: Record<string, unknown>) {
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
  render(
    <OrderCard
      order={order as never}
      staff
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
  catalog: vi.fn(),
  customers: vi.fn(),
  invalidateCatalog: vi.fn(),
  invalidate: vi.fn(),
  queue: vi.fn(),
  transition: vi.fn(),
}));
vi.mock('@/lib/trpc', () => {
  const empty = { useQuery: () => ({ data: [] }) };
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
              customer: { id: 'customer' },
            },
          }),
        },
        catalog: { useQuery: (input: unknown) => ({ data: mocks.catalog(input) }) },
        mine: empty,
        staffQueue: { useQuery: () => mocks.queue() ?? { data: [] } },
        customers: { useQuery: (input: unknown) => ({ data: mocks.customers(input) ?? [] }) },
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
    mocks.catalog.mockReturnValue([strip]);
    mocks.invalidateCatalog.mockReset();
    mocks.place.mockReset().mockRejectedValue(conflict);
  });
  afterEach(() => {
    mocks.branches.mockReset();
    mocks.catalog.mockReset();
    mocks.customers.mockReset();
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

  it('keeps the staff-selected customer through a quote refresh until the phone search changes', async () => {
    const customer = {
      id: 'linked-customer',
      displayName: 'Synthetic customer',
      phoneLast4: '8745',
    };
    const updatedQuote = { unitsPerPack: 12, unitPriceMinor: 2450 };
    mocks.queue.mockReturnValue({ isSuccess: true, data: [] });
    mocks.customers.mockImplementation(({ query }) =>
      query === '8745' || query === '874' ? [customer] : []
    );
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
    add();
    expect(place).toBeEnabled();
    fireEvent.input(search, { target: { value: '874' }, inputType: 'deleteContentBackward' });
    expect(mocks.customers).toHaveBeenLastCalledWith({ query: '874' });
    expect(screen.getByRole('option', { name: 'Synthetic customer · •••• 8745' })).toBeVisible();
    expect(place).toBeDisabled();
    fireEvent.click(place);
    expect(mocks.place).toHaveBeenCalledTimes(2);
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
