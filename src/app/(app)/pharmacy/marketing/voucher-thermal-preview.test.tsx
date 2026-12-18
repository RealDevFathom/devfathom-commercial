import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { VoucherPanel, type VoucherPanelVoucher } from './voucher-panel';

const submit = vi.hoisted(() => vi.fn());
vi.mock('./actions', () => ({ marketingAction: submit }));

function details(overrides: Partial<VoucherPanelVoucher> = {}) {
  const voucher = Object.freeze({
    id: 'test-id',
    code: 'TEST-123',
    name: 'Sample',
    discountMinor: 12345,
    eligibleCategories: ['NON_DRUG'],
    maxUses: 4,
    usedCount: 1,
    validUntil: '2099-06-30T19:00:00Z',
    active: true,
    revokedAt: null,
    messages: { print: 'All products, PKR 500', whatsapp: 'Sample message' },
    ...overrides,
  });
  render(
    <VoucherPanel
      approvalKind="PIN"
      branchId="test"
      vouchers={[voucher]}
      approvers={[]}
      unavailable={false}
      timeZone="Asia/Karachi"
    />
  );
  fireEvent.click(screen.getByText('Details'));
  return voucher;
}

it('renders the saved terms to the offline preview and cancels or repeats without submitting', () => {
  const voucher = details();
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  try {
    const button = screen.getByRole('button', { name: 'Thermal print preview' });
    const sink = vi.fn();
    for (const cancel of ['click', 'Escape']) {
      fireEvent.click(button);
      sink(screen.getByRole('group', { name: 'Thermal voucher' }).textContent);
      if (cancel === 'click')
        fireEvent.click(screen.getByRole('button', { name: 'Cancel preview' }));
      else fireEvent.keyDown(button, { key: 'Escape' });
      expect(screen.queryByRole('group', { name: 'Thermal voucher' })).toBeNull();
    }
    const slip =
      'DISCOUNT VOUCHER\nTEST-123\nPKR 123.45 off\nOne non-drug item only\nLast day: 30 Jun 2099\nMedicines excluded / Adviyaat shamil nahin';
    expect(sink.mock.calls).toEqual([[slip], [slip]]);
    expect(voucher.usedCount).toBe(1);
    expect(submit).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  } finally {
    print.mockRestore();
  }
});

it.each<Partial<VoucherPanelVoucher>>([
  { eligibleCategories: undefined },
  { eligibleCategories: [] },
  { eligibleCategories: ['NON_DRUG', 'RX'] },
  { eligibleCategories: ['RX'] },
  { active: false },
  { revokedAt: new Date() },
  { usedCount: 4 },
  { validUntil: '2000-01-01' },
  { validUntil: 'invalid' },
  { discountMinor: 0 },
  { code: '' },
])('withholds preview for unsupported or inactive records %j', (override) => {
  details(override);
  expect(screen.queryByText('Thermal print preview')).toBeNull();
});

it('checks expiry again when an old page opens the preview', () => {
  details();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2099-06-30T19:00:00Z'));
  try {
    fireEvent.click(screen.getByText('Thermal print preview'));
    expect(screen.getByText('Voucher expired. Refresh the list.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Thermal voucher' })).toBeNull();
  } finally {
    now.mockRestore();
  }
});

it('does not restore an open preview when Details reopens at expiry', async () => {
  const expiry = Date.parse('2099-06-30T19:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(expiry - 1);
    const voucher = details();
    const summary = screen.getByText('Details');
    const disclosure = summary.closest('details')!;
    fireEvent.click(screen.getByRole('button', { name: 'Thermal print preview' }));
    expect(screen.getByRole('group', { name: 'Thermal voucher' })).toBeVisible();

    await act(async () => {
      const closed = new Promise<void>((resolve) =>
        disclosure.addEventListener('toggle', () => resolve(), { once: true })
      );
      fireEvent.click(summary);
      await closed;
    });
    expect(disclosure.open).toBe(false);
    vi.setSystemTime(expiry);
    fireEvent.click(summary);
    expect(disclosure.open).toBe(true);
    expect(screen.queryByRole('group', { name: 'Thermal voucher' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Thermal print preview' }));
    expect(screen.getByText('Voucher expired. Refresh the list.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Thermal voucher' })).toBeNull();
    expect(voucher.usedCount).toBe(1);
    expect(submit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
