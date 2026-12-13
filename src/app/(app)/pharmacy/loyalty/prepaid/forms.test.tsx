import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { selectFieldControl } from '@/lib/testing/select-field';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mode = vi.hoisted(() => ({ required: true }));
vi.mock('@/lib/trpc', () => ({
  trpc: { approvalAuthenticator: { mode: { useQuery: () => ({ data: mode }) } } },
}));
const actions = vi.hoisted(() => ({ record: vi.fn(), save: vi.fn(), pin: vi.fn() }));
vi.mock('./actions', () => ({
  recordPrepaid: actions.record,
  savePrepaid: actions.save,
  setCustomerPrepaidPin: actions.pin,
}));

import { PREPAID_DRAFT_KEY, PrepaidPaymentForm, PrepaidPinForm, TierSettingsForm } from './forms';

const props = {
  drawers: [{ branchId: 'branch-a', deviceId: 'counter-a', label: 'Counter A' }],
  customers: [{ id: 'customer-a', displayName: 'Synthetic customer', pinSet: true, pinVersion: 4 }],
  branches: [{ id: 'branch-a', name: 'Main' }],
};
const reference = () =>
  (document.querySelector('input[name="idempotencyKey"]') as HTMLInputElement).value;

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
});
afterEach(() => cleanup());

describe('R3.4 prepaid payment draft reference', () => {
  it('keeps the first reference when the form is reopened before a receipt arrives', async () => {
    const first = render(<PrepaidPaymentForm {...props} paymentReference="reference-first" />);
    await waitFor(() =>
      expect(window.sessionStorage.getItem(PREPAID_DRAFT_KEY)).toBe('reference-first')
    );
    first.unmount();
    // The page renders a new reference on every load; the open draft keeps its own.
    render(<PrepaidPaymentForm {...props} paymentReference="reference-second" />);
    await waitFor(() => expect(reference()).toBe('reference-first'));
  });

  it('retries a lost confirmation with the same reference, then ends the draft at the receipt', async () => {
    actions.record
      .mockResolvedValueOnce({ status: 'error', message: 'Payment was not confirmed.' })
      .mockResolvedValueOnce({
        status: 'saved',
        message: 'Payment recorded. Print the receipt for the customer.',
        receipt: {
          id: 'entry-a',
          amountMinor: 2500,
          balanceMinor: 2500,
          refundable: true,
          tier: null,
          createdAt: '2026-12-01T09:00:00.000Z',
        },
      });
    render(<PrepaidPaymentForm {...props} paymentReference="reference-first" />);
    fireEvent.change(screen.getByLabelText('Amount (PKR)'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record cash received' }));
    await screen.findByText('Payment was not confirmed.');
    // S2: an unconfirmed payment may already be recorded, so the only way on is the same
    // reference: no new draft (and new reference) is offered.
    expect(
      screen.queryByRole('button', { name: /start a new payment|start another payment/i })
    ).toBeNull();
    expect(
      screen.getByText(
        'Retrying uses the same payment reference. If the first attempt was recorded, you see that record; it is never recorded twice.'
      )
    ).toBeInTheDocument();
    // React resets the form after an action; the owner re-enters the same amount and retries.
    fireEvent.change(screen.getByLabelText('Amount (PKR)'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry with the same reference' }));
    await screen.findByText('Payment recorded. Print the receipt for the customer.');
    const keys = actions.record.mock.calls.map(([, form]) =>
      (form as FormData).get('idempotencyKey')
    );
    expect(keys).toEqual(['reference-first', 'reference-first']);
    expect(window.sessionStorage.getItem(PREPAID_DRAFT_KEY)).toBeNull();
  });
});

describe('R3.9 payment with a new customer PIN', () => {
  it('sends the customer’s PIN version as the form was opened, even after a refresh', () => {
    const view = render(<PrepaidPaymentForm {...props} paymentReference="reference-pin" />);
    const version = () =>
      (document.querySelector('input[name="expectedPinVersion"]') as HTMLInputElement).value;
    expect(version()).toBe('4');
    view.rerender(
      <PrepaidPaymentForm
        {...props}
        customers={[{ ...props.customers[0]!, pinVersion: 5 }]}
        paymentReference="reference-pin"
      />
    );
    expect(version()).toBe('4');
  });
});

describe('S3 reused payment reference', () => {
  it('shows that the first payment was recorded and offers only a new payment', async () => {
    window.sessionStorage.setItem(PREPAID_DRAFT_KEY, 'reference-used');
    actions.record.mockResolvedValue({
      status: 'error',
      message:
        'This payment reference was already used: an upfront payment of PKR 100.00 was recorded.',
      alreadyRecorded: true,
    });
    render(<PrepaidPaymentForm {...props} paymentReference="reference-new" />);
    fireEvent.change(screen.getByLabelText('Amount (PKR)'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record cash received' }));
    await screen.findByText(/an upfront payment of PKR 100\.00 was recorded/);
    expect(screen.getByRole('button', { name: 'Start another payment' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry with the same reference' })).toBeNull();
    // The used reference's draft is over: a new payment gets a new reference. The draft is
    // cleared in an effect after the message is painted, so wait for it.
    await waitFor(() => expect(window.sessionStorage.getItem(PREPAID_DRAFT_KEY)).toBeNull());
  });
});

describe('R3.6 tier settings version', () => {
  const expected = () =>
    (document.querySelector('input[name="expectedVersion"]') as HTMLInputElement).value;
  const bronze = [{ name: 'Bronze', upfrontMinor: 10000, discountBasisPoints: 200 }];

  it('keeps the opened version when another tab’s newer settings refresh the page', () => {
    const view = render(<TierSettingsForm tiers={bronze} refundable={false} version={3} />);
    // A refresh (for example after recording a payment) brings version 4 but keeps these rows.
    view.rerender(<TierSettingsForm tiers={bronze} refundable={false} version={4} />);
    expect(expected()).toBe('3');
  });

  it('moves to the version its own save created', async () => {
    actions.save.mockResolvedValue({
      status: 'saved',
      message: 'Dated tier settings saved.',
      version: 4,
    });
    render(<TierSettingsForm tiers={bronze} refundable={false} version={3} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save dated settings' }));
    await screen.findByText('Dated tier settings saved.');
    expect(expected()).toBe('4');
  });

  it('submits the version the form was opened on', () => {
    render(<TierSettingsForm tiers={[]} refundable={false} version={7} />);
    expect(
      (document.querySelector('input[name="expectedVersion"]') as HTMLInputElement).value
    ).toBe('7');
  });
});

describe('R3.9 customer PIN reset version', () => {
  const expected = () =>
    (document.querySelector('input[name="expectedPinVersion"]') as HTMLInputElement).value;
  const customers = (a: number, b: number) => [
    { id: 'customer-a', displayName: 'Synthetic A', pinVersion: a },
    { id: 'customer-b', displayName: 'Synthetic B', pinVersion: b },
  ];

  it('sends the selected customer’s PIN version as the form was opened', () => {
    const view = render(<PrepaidPinForm customers={customers(2, 5)} />);
    expect(expected()).toBe('2');
    fireEvent.change(document.querySelector('select[name="customerId"]')!, {
      target: { value: 'customer-b' },
    });
    expect(expected()).toBe('5');
    // A refresh bringing another reset's newer version does not move this form's draft.
    view.rerender(<PrepaidPinForm customers={customers(2, 6)} />);
    expect(expected()).toBe('5');
  });

  it('moves to the version its own reset created', async () => {
    actions.pin.mockResolvedValue({
      status: 'saved',
      message: 'The customer’s new prepaid PIN is set.',
      pin: { customerId: 'customer-a', version: 3 },
    });
    render(<PrepaidPinForm customers={customers(2, 5)} />);
    fireEvent.change(screen.getByLabelText('New prepaid PIN (customer types it)'), {
      target: { value: '7310' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Set prepaid PIN' }));
    await screen.findByText('The customer’s new prepaid PIN is set.');
    expect(expected()).toBe('3');
  });
});

it.each([true, false])(
  'keeps customer PINs separate from owner refund approval (codes: %s)',
  (required) => {
    mode.required = required;
    render(
      <PrepaidPaymentForm
        paymentReference="payment-1"
        branches={[{ id: 'branch', name: 'Main' }]}
        drawers={[{ branchId: 'branch', deviceId: 'drawer', label: 'Drawer' }]}
        customers={[{ id: 'customer', displayName: 'Customer', pinSet: false, pinVersion: 0 }]}
      />
    );
    expect(screen.getByLabelText(/Customer’s new prepaid PIN/)).toHaveAttribute(
      'pattern',
      '[0-9]{4,8}'
    );
    fireEvent.change(selectFieldControl(screen.getByRole('combobox', { name: /Movement/i })), {
      target: { value: 'REFUND' },
    });
    expect(
      screen.getByLabelText(required ? /Your owner authenticator code/ : /Your owner PIN/)
    ).toHaveAttribute('pattern', required ? '[0-9]{6}' : '[0-9]{4,8}');
  }
);

it('prints a human entry number on the receipt, never the internal entry id', async () => {
  actions.record.mockResolvedValue({
    status: 'saved',
    message: 'Payment recorded. Print the receipt for the customer.',
    receipt: {
      id: 'cm9internalentryid0000000000',
      sequence: 4,
      amountMinor: 500000,
      balanceMinor: 500000,
      refundable: true,
      tier: 'Silver',
      createdAt: '2026-11-01T10:00:00.000Z',
    },
  });
  const { container } = render(
    <PrepaidPaymentForm
      paymentReference="payment-1"
      branches={[{ id: 'branch', name: 'Main' }]}
      drawers={[{ branchId: 'branch', deviceId: 'drawer', label: 'Drawer' }]}
      customers={[{ id: 'customer', displayName: 'Customer', pinSet: true, pinVersion: 0 }]}
    />
  );
  fireEvent.submit(container.querySelector('form')!);
  await waitFor(() => expect(screen.getByText('Entry no. 4')).toBeVisible());
  expect(document.body.textContent).not.toContain('cm9internalentryid0000000000');
  expect(screen.queryByText(/Reference:/)).toBeNull();
});
