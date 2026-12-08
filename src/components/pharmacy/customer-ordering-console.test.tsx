import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { customerOrderingErrorMessage, OrderCard } from './customer-ordering-console';

vi.mock('@/lib/trpc', () => ({ trpc: {} }));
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
