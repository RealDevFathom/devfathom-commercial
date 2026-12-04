import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { selectFieldControl } from '@/lib/testing/select-field';
import { PrepaidPaymentForm } from './forms';

const mode = vi.hoisted(() => ({ required: true }));
vi.mock('@/lib/trpc', () => ({
  trpc: { approvalAuthenticator: { mode: { useQuery: () => ({ data: mode }) } } },
}));
vi.mock('./actions', () => ({
  recordPrepaid: vi.fn(),
  savePrepaid: vi.fn(),
  setCustomerPrepaidPin: vi.fn(),
}));

it.each([true, false])(
  'keeps customer PINs separate from owner refund approval (codes: %s)',
  (required) => {
    mode.required = required;
    render(
      <PrepaidPaymentForm
        paymentReference="payment-1"
        branches={[{ id: 'branch', name: 'Main' }]}
        drawers={[{ branchId: 'branch', deviceId: 'drawer', label: 'Drawer' }]}
        customers={[{ id: 'customer', displayName: 'Customer', pinSet: false }]}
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
