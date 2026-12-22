// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as counterCopy from '@/lib/pharmacy/counter-copy';
import { CounterOpenBills, type CounterOpenBill } from './counter-open-bills';

afterEach(cleanup);

const bills: CounterOpenBill[] = [
  {
    saleId: 'a',
    status: 'OPEN',
    createdAt: '2026-12-08T05:30:00Z',
    openedBy: null,
    lineCount: 3,
    reservedUnits: 6,
    netMinor: 12000,
    tenderedMinor: 0,
    customerOrder: false,
  },
  {
    saleId: 'b',
    status: 'HELD',
    createdAt: '2026-12-08T06:30:00Z',
    openedBy: null,
    lineCount: 1,
    reservedUnits: 1,
    netMinor: 500,
    tenderedMinor: 0,
    customerOrder: false,
  },
];

function renderList(timeZone?: string) {
  render(
    <CounterOpenBills
      bills={bills}
      loading={false}
      error={null}
      activeSaleId={null}
      disabled={false}
      onRefresh={vi.fn()}
      onResume={vi.fn().mockResolvedValue(true)}
      onVoid={vi.fn().mockResolvedValue(true)}
      timeZone={timeZone}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: /Open bills/ }));
}

describe('QA 07.04 open bills name each bill', () => {
  it('gives every Resume and Void button the time, lines and amount of its bill', () => {
    renderList();
    const resume = screen.getAllByRole('button', { name: /^Resume: bill opened/ });
    const voids = screen.getAllByRole('button', { name: /^Void bill opened/ });
    expect(resume).toHaveLength(2);
    expect(voids).toHaveLength(2);
    expect(voids[0]).toHaveAccessibleName(/3 lines, .*120/);
    expect(voids[1]).toHaveAccessibleName(/1 line, .*5/);
    expect(voids[0].getAttribute('aria-label')).not.toBe(voids[1].getAttribute('aria-label'));
  });

  it('repeats the same words in the void dialog', () => {
    renderList();
    fireEvent.click(screen.getAllByRole('button', { name: /^Void bill opened/ })[0]);
    const dialog = screen.getByText('Void this bill?').closest('form')!;
    expect(within(dialog).getByText(/Bill opened .*3 lines, .*120/)).toBeVisible();
  });
});

describe('QA 07.04 open bill times use the shop zone', () => {
  it('shows the opened time and the void summary in the zone passed in', () => {
    renderList('Pacific/Auckland');
    // 05:30 UTC is 18:30 in Auckland (NZDT) and 10:30 in Karachi.
    expect(screen.getByText(/^Opened .*6:30 PM/)).toBeVisible();
    expect(screen.queryByText(/10:30 AM/)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: /^Void bill opened .*6:30 PM/ })[0]);
    const dialog = screen.getByText('Void this bill?').closest('form')!;
    expect(within(dialog).getByText(/Bill opened .*6:30 PM.*3 lines/)).toBeVisible();
  });
  it('shows Karachi time when that is the shop zone', () => {
    renderList('Asia/Karachi');
    expect(screen.getByText(/^Opened .*10:30 AM/)).toBeVisible();
  });
});

describe('open bill refresh safety', () => {
  type ListProps = Parameters<typeof CounterOpenBills>[0];
  const first = { ...bills[0], lineCount: 1, reservedUnits: 1, netMinor: 250 };
  const second = { ...first, lineCount: 2, reservedUnits: 2, netMinor: 500 };
  const voidAction = () => screen.getByRole('button', { name: /^Void bill opened/ });
  const confirm = () => screen.getByRole('button', { name: 'Void bill' });

  function mountList(initial: Partial<ListProps> = {}) {
    const props = {
      bills: [first],
      loading: false,
      error: null,
      activeSaleId: null,
      disabled: false,
      onRefresh: vi.fn(),
      onResume: vi.fn().mockResolvedValue(true),
      onVoid: vi.fn().mockResolvedValue(true),
      ...initial,
    };
    const { rerender } = render(<CounterOpenBills {...props} />);
    return {
      ...props,
      update: (next: Partial<ListProps>) => rerender(<CounterOpenBills {...props} {...next} />),
    };
  }

  function openList(initial: Partial<ListProps> = {}) {
    const list = mountList(initial);
    fireEvent.click(screen.getByRole('button', { name: /^Open bills/ }));
    return list;
  }

  function chooseReason() {
    fireEvent.click(voidAction());
    fireEvent.click(screen.getByRole('radio', { name: 'Duplicate bill' }));
    expect(confirm()).toBeEnabled();
  }

  async function expectClosed() {
    await waitFor(() => expect(screen.queryByText('Void this bill?')).not.toBeInTheDocument());
  }

  it('defers time formatting while closed and opens with the latest bills', async () => {
    const format = vi.spyOn(counterCopy, 'formatShopTime');
    try {
      const { update, onRefresh, onResume } = mountList({ timeZone: 'Asia/Karachi' });
      const trigger = screen.getByRole('button', { name: 'Open bills (1)' });
      expect(format).not.toHaveBeenCalled();

      const latest = { ...second, openedBy: 'Shift lead' };
      update({ bills: [latest, bills[1]], timeZone: 'Pacific/Auckland' });
      expect(trigger).toHaveAccessibleName('Open bills (2)');
      expect(format).not.toHaveBeenCalled();
      expect(onRefresh).not.toHaveBeenCalled();

      fireEvent.click(trigger);
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(format).toHaveBeenCalledWith(latest.createdAt, 'Pacific/Auckland');
      expect(screen.getByText(/^Opened .*6:30 PM.* by Shift lead$/)).toBeVisible();
      const resume = screen.getByRole('button', {
        name: /^Resume: bill opened .*6:30 PM.*, 2 lines, 5\.00$/,
      });
      expect(
        screen.getByRole('button', { name: /^Void bill opened .*6:30 PM.*, 2 lines, 5\.00$/ })
      ).toBeEnabled();
      await act(async () => {
        fireEvent.click(resume);
      });
      expect(onResume).toHaveBeenCalledExactlyOnceWith(latest);
    } finally {
      format.mockRestore();
    }
  });

  it('locks cached actions while the opening refresh is pending', async () => {
    const refresh = Promise.withResolvers<void>();
    const { update, onResume } = openList({ onRefresh: () => refresh.promise });
    const resume = screen.getByRole('button', { name: /^Resume/ });
    expect(voidAction()).toHaveAccessibleName(/1 line, 2\.50$/);
    expect(voidAction()).toBeDisabled();
    expect(resume).toBeDisabled();
    fireEvent.click(resume);
    fireEvent.click(voidAction());
    expect(onResume).not.toHaveBeenCalled();
    expect(screen.queryByText('Void this bill?')).toBeNull();
    update({ bills: [second] });
    await act(async () => refresh.resolve());
    expect(voidAction()).toHaveAccessibleName(/2 lines, 5\.00$/);
    expect(voidAction()).toBeEnabled();
  });

  it.each([
    { state: 'loading', flags: { loading: true }, message: /refreshing open bills/i },
    { state: 'paused', flags: { paused: true }, message: /connection/i },
  ])('explains why cached actions are locked while $state', ({ flags, message }) => {
    const { update } = openList();
    update(flags);
    expect(voidAction()).toBeDisabled();
    expect(voidAction()).toHaveAccessibleDescription(message);
    expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: /^Resume/ })).toBeDisabled();
    update({ bills: [second] });
    expect(voidAction()).toBeEnabled();
  });

  it('waits for a fresh list when a busy counter becomes available', async () => {
    const refresh = Promise.withResolvers<void>();
    const onAfterBusy = vi.fn(() => refresh.promise);
    const { update, onRefresh } = openList({ disabled: true, onAfterBusy });
    expect(onRefresh).not.toHaveBeenCalled();
    expect(voidAction()).toBeDisabled();
    update({ disabled: false });
    expect(onAfterBusy).toHaveBeenCalledTimes(1);
    expect(voidAction()).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Resume/ })).toBeDisabled();
    update({ disabled: false, bills: [second] });
    await act(async () => refresh.resolve());
    expect(voidAction()).toHaveAccessibleName(/2 lines, 5\.00$/);
    expect(voidAction()).toBeEnabled();
  });

  it('requires a new reason after a second add changes the bill from 2.50 to 5.00', async () => {
    const { update, onVoid } = openList();
    chooseReason();
    expect(screen.getByText(/Bill opened .*1 line, 2\.50/)).toBeVisible();
    update({ bills: [second] });
    await expectClosed();
    fireEvent.click(voidAction());
    expect(screen.getByText(/Bill opened .*2 lines, 5\.00/)).toBeVisible();
    expect(screen.getByRole('radio', { name: 'Duplicate bill' })).not.toBeChecked();
    expect(confirm()).toBeDisabled();
    fireEvent.click(confirm());
    expect(onVoid).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'Wrong items scanned' }));
    fireEvent.click(confirm());
    await expectClosed();
    expect(onVoid).toHaveBeenCalledExactlyOnceWith(second, { code: 'WRONG_ITEMS' });
  });

  it.each([
    { change: 'only the total changes', next: { bills: [{ ...first, netMinor: 500 }] } },
    { change: 'only the units change', next: { bills: [{ ...first, reservedUnits: 2 }] } },
    { change: 'payment arrives', next: { bills: [{ ...first, tenderedMinor: 100 }] } },
    { change: 'the bill disappears', next: { bills: [] } },
    { change: 'a refresh begins', next: { loading: true } },
    { change: 'the counter becomes busy', next: { disabled: true } },
  ])('discards the confirmation when $change', async ({ next }) => {
    const { update, onVoid } = openList();
    chooseReason();
    update(next);
    await expectClosed();
    update({ bills: [first] });
    expect(screen.queryByText('Void this bill?')).toBeNull();
    expect(onVoid).not.toHaveBeenCalled();
  });

  it('clears the reason on refresh failure and allows review after Retry', async () => {
    const { update, onVoid, onRefresh } = openList();
    chooseReason();
    update({ error: 'Open bills could not be loaded.' });
    await expectClosed();
    expect(screen.getByRole('alert')).toHaveTextContent('Open bills could not be loaded.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRefresh).toHaveBeenCalledTimes(2);
    update({ bills: [first] });
    fireEvent.click(voidAction());
    expect(confirm()).toBeDisabled();
    expect(onVoid).not.toHaveBeenCalled();
  });

  it('keeps a chosen reason when a fresh copy of the same bill arrives', () => {
    const { update } = openList();
    chooseReason();
    update({ bills: [{ ...first }] });
    expect(screen.getByRole('radio', { name: 'Duplicate bill' })).toBeChecked();
    expect(confirm()).toBeEnabled();
  });
});
