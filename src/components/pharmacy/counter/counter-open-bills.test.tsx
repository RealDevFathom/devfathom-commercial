// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
