import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { CounterCart } from '@/lib/pharmacy/counter';
import { counterAlertsFor } from '@/lib/pharmacy/counter-alerts';
import { NON_DRUG_NO_EXPIRY } from '@/lib/pharmacy/product-class';
import { expiryInstant } from '@/lib/pharmacy/stock-ledger';

import {
  CounterCartPanel,
  CounterLotOverride,
  nearExpiryDays,
  type CounterLotOption,
  type CounterLotOverrideProps,
} from './counter-cart';

const NOW = new Date('2026-09-29T00:00:00.000Z');
const inDays = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();

function cart(expiries: string[]): CounterCart {
  return {
    saleId: 'sale-a',
    status: 'OPEN',
    receiptNumber: null,
    lines: [
      {
        saleLineId: 'line-a',
        medicineId: 'medicine-a',
        medicineName: 'Synthetic tablet',
        strength: null,
        presentation: 'Tablet',
        saleUnit: 'STRIP',
        quantity: 1,
        canonicalUnits: 10,
        unitPriceMinor: 2500,
        proRataCeilingMinor: 2500,
        discountMinor: 0,
        lineTotalMinor: 2500,
        rx: false,
        controlled: false,
        restricted: false,
        highAlert: false,
        lasa: false,
        coldChain: false,
        emergencySupply: false,
        allocations: expiries.map((expiresAt, index) => ({
          inventoryLotId: `lot-${index}`,
          batchNumber: `B-${index}`,
          expiresAt,
          canonicalUnits: 5,
          stockLocationCode: 'STORE-1',
          overridden: index > 0,
        })),
      },
    ],
    totals: { grossMinor: 2500, discountMinor: 0, netMinor: 2500, tenderedMinor: 0 },
  };
}

describe('nearExpiryDays', () => {
  // Stored expiries are the exclusive boundary: Karachi midnight after the printed date.
  const printed = (date: string) =>
    expiryInstant(new Date(`${date}T00:00:00.000Z`), 'DAY').toISOString();
  const KARACHI = 'Asia/Karachi';
  const MIDDAY = new Date('2026-09-02T07:00:00.000Z'); // 12:00 on 2 Sep in Karachi

  it.each([
    ['2026-09-02', 0],
    ['2026-09-03', 1],
    ['2026-12-01', 90], // the server counts the 90th day too (days <= window)
    ['2026-12-02', null],
    ['2026-09-01', null], // printed yesterday: expired and sale-blocked
  ])('printed %s → %s', (date, expected) => {
    expect(nearExpiryDays(printed(date), MIDDAY, KARACHI)).toBe(expected);
  });

  it('is not near expiry from the boundary on, and has no gap before it', () => {
    const expiry = printed('2026-09-02');
    expect(nearExpiryDays(expiry, new Date('2026-09-02T18:59:59.999Z'), KARACHI)).toBe(0);
    expect(nearExpiryDays(expiry, new Date('2026-09-02T19:00:00.000Z'), KARACHI)).toBeNull();
  });

  it('never differs from the counter alert for the same lot and instant', () => {
    const now = new Date('2026-09-02T07:00:00.000Z');
    for (const date of ['2026-09-01', '2026-09-02', '2026-12-01', '2026-12-02']) {
      const alert = counterAlertsFor(
        [
          {
            ref: 'l',
            medicine: {
              medicineId: 'm',
              displayName: 'M',
              rx: false,
              controlled: false,
              restricted: false,
              highAlert: false,
              lasa: false,
              coldChain: false,
            },
            blocked: [],
            prescription: null,
            requestedCanonicalUnits: 1,
            nearestSafeExpiry: new Date(printed(date)),
            discountMinor: 0,
          },
        ],
        { at: now, timeZone: KARACHI }
      ).some((a) => a.code === 'NEAR_EXPIRY_BATCH');
      expect(nearExpiryDays(printed(date), now, KARACHI) !== null, date).toBe(alert);
    }
  });

  it('is never near for an expiry that was never recorded', () => {
    expect(nearExpiryDays(null, MIDDAY, KARACHI)).toBeNull();
  });
});

describe('CounterCartPanel', () => {
  it('uses Studio body text only for safety block remedies on the bill', () => {
    const value = cart([]);
    const saleLineRef = value.lines[0]!.saleLineId;
    render(
      <CounterCartPanel
        cart={value}
        state="ready"
        onRetry={vi.fn()}
        now={NOW}
        alerts={[
          {
            key: 'pack',
            saleLineRef,
            severity: 'SAFETY_BLOCK',
            code: 'PACK_MISMATCH',
            message: 'Pack mismatch',
            remedy: 'Scan a matching pack.',
          },
          {
            key: 'advice',
            saleLineRef,
            severity: 'CLINICAL_ADVICE',
            code: 'COLD_CHAIN_HANDLING',
            message: 'Cold chain',
            remedy: 'Keep refrigerated.',
          },
        ]}
      />
    );
    const block = within(screen.getByRole('alert'));
    expect(block.getByText('Scan a matching pack.')).toHaveClass('text-text-body');
    expect(screen.getByText('Keep refrigerated.')).not.toHaveClass('text-text-body');
  });

  it('QA 07.10: a one-unit batch reads "1 unit", not "1 units"', () => {
    const value = cart([inDays(400)]);
    value.lines[0]!.allocations[0]!.canonicalUnits = 1;
    render(<CounterCartPanel cart={value} state="ready" onRetry={vi.fn()} now={NOW} />);
    const list = within(screen.getByRole('table', { name: 'Cart lines' })).getByRole('list');
    expect(list).toHaveTextContent(/1 unit(?!s)/);
    expect(list).not.toHaveTextContent('1 units');
  });

  it('renders five table columns with the actual selling unit, quantity, price, and net amount', () => {
    const value = cart([inDays(400)]);
    value.lines[0] = {
      ...value.lines[0]!,
      quantity: 2,
      canonicalUnits: 20,
      discountMinor: 300,
      lineTotalMinor: 4700,
    };
    render(<CounterCartPanel cart={value} state="ready" onRetry={vi.fn()} now={NOW} />);
    const table = screen.getByRole('table', { name: 'Cart lines' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent)
    ).toEqual(['#', 'Medicine', 'Unit × qty', 'Batch · Expiry', 'Amount']);
    const medicine = within(table).getByRole('rowheader', { name: /Synthetic tablet/ });
    const row = medicine.closest('tr')!;
    expect(
      within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent)
    ).toEqual(['1', '2 × strip20 units', expect.stringContaining('Batch B-0'), '47.00']);
    expect(within(medicine).getByText('Tablet · PKR 25.00 per strip · less 3.00')).toBeVisible();
    expect(within(row).getByRole('list')).toHaveTextContent('Rack STORE-1');
    expect(screen.queryByText('Gross')).toBeNull();
    expect(screen.queryByText('Tendered')).toBeNull();
    expect(screen.queryByText('Balance')).toBeNull();
  });

  it('uses the organisation currency for the sale unit price', () => {
    render(
      <CounterCartPanel cart={cart([])} state="ready" onRetry={vi.fn()} now={NOW} currency="AED" />
    );
    const medicine = within(screen.getByRole('rowheader'));
    expect(medicine.getByText('Tablet · AED 25.00 per strip')).toBeVisible();
  });

  it.each([
    {
      saleUnit: 'PACK',
      grossMinor: 5000,
      discountMinor: 300,
      price: 'PKR 25.00 per pack (average) · less 3.00',
      amount: '47.00',
    },
    {
      saleUnit: 'STRIP',
      grossMinor: 5001,
      discountMinor: 0,
      price: 'PKR 50.01 for 2 strips',
      amount: '50.01',
    },
    // The net divides evenly here, but the gross still has a paisa left over.
    {
      saleUnit: 'STRIP',
      grossMinor: 5001,
      discountMinor: 1,
      price: 'PKR 50.01 for 2 strips · less 0.01',
      amount: '50.00',
    },
  ] as const)(
    'shows the mixed-batch price "$price" and net $amount',
    ({ saleUnit, grossMinor, discountMinor, price, amount }) => {
      const bill = cart([inDays(400), inDays(401)]);
      const line = bill.lines[0]!;
      const netMinor = grossMinor - discountMinor;
      bill.lines[0] = {
        ...line,
        saleUnit,
        quantity: 2,
        canonicalUnits: 20,
        allocations: line.allocations.map((lot) => ({
          ...lot,
          canonicalUnits: 10,
          overridden: false,
        })),
        discountMinor,
        lineTotalMinor: netMinor,
      };
      bill.totals = { grossMinor, discountMinor, netMinor, tenderedMinor: 0 };
      render(<CounterCartPanel cart={bill} state="ready" onRetry={vi.fn()} now={NOW} />);
      const medicine = within(screen.getByRole('rowheader'));
      expect(medicine.getByText(`Tablet · ${price}`)).toBeVisible();
      expect(screen.getByRole('cell', { name: amount })).toBeVisible();
    }
  );

  it('renders actual line-specific notes and safety remedies once, without treating expiry as FEFO', () => {
    const value = cart([inDays(31)]);
    const line = value.lines[0]!;
    line.rx = true;
    line.allocations[0]!.overridden = true;
    const alerts = counterAlertsFor(
      [
        {
          ref: line.saleLineId,
          medicine: { ...line, displayName: line.medicineName },
          blocked: [],
          prescription: null,
          requestedCanonicalUnits: line.canonicalUnits,
          nearestSafeExpiry: new Date(inDays(31)),
          discountMinor: line.discountMinor,
        },
        {
          ref: 'another-line',
          medicine: { ...line, medicineId: 'another-medicine', displayName: 'Another medicine' },
          blocked: [],
          prescription: null,
          requestedCanonicalUnits: 1,
          nearestSafeExpiry: null,
          discountMinor: 0,
        },
      ],
      { at: NOW }
    );
    render(
      <CounterCartPanel cart={value} state="ready" onRetry={vi.fn()} alerts={alerts} now={NOW} />
    );
    const note = screen.getByText(
      'Synthetic tablet dispenses from a batch expiring in 30 day(s). 30-day near-expiry alert.'
    );
    expect(note.parentElement?.parentElement).toHaveTextContent(
      'Tell the customer the expiry before completing the sale.'
    );
    expect(note.closest('[role="alert"]')).toBeNull();
    expect(screen.getAllByText('Commercial')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Synthetic tablet requires a prescription');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Attach a captured prescription and have a pharmacist verify it.'
    );
    expect(screen.queryByText(/Another medicine/)).toBeNull();
    expect(screen.queryByText('Earliest expiry')).toBeNull();
    expect(screen.getByText('Batch override')).toBeInTheDocument();
  });

  it('keeps loading, unopened, empty, and retry states actionable', () => {
    const retry = vi.fn();
    const { rerender } = render(<CounterCartPanel cart={null} state="idle" onRetry={retry} />);
    expect(screen.getByText(/No bill is open/)).toBeInTheDocument();
    rerender(<CounterCartPanel cart={null} state="loading" onRetry={retry} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading the bill');
    rerender(<CounterCartPanel cart={{ ...cart([]), lines: [] }} state="ready" onRetry={retry} />);
    expect(screen.getByText(/Scan or search a medicine/)).toBeInTheDocument();
    rerender(
      <CounterCartPanel cart={null} state="error" error="Connection lost." onRetry={retry} />
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Connection lost.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('shows batch, expiry and a near-expiry warning only on the batch under 90 days', () => {
    render(
      <CounterCartPanel
        cart={cart([inDays(31), inDays(400)])}
        state="ready"
        onRetry={vi.fn()}
        now={NOW}
      />
    );
    const allocation = screen.getByRole('list', { name: 'Batch allocation for Synthetic tablet' });
    const [first, second] = within(allocation).getAllByRole('listitem');
    expect(first).toHaveTextContent('Batch B-0');
    expect(first).toHaveTextContent('Earliest expiry');
    expect(first).toHaveTextContent('Near expiry · 30 d');
    expect(second).toHaveTextContent('Batch B-1');
    expect(second).toHaveTextContent('Batch override');
    expect(second).not.toHaveTextContent('Near expiry');
  });

  it('wraps medicine metadata and keeps every safety badge separate from it', () => {
    const value = cart([inDays(400)]);
    value.lines[0] = {
      ...value.lines[0]!,
      presentation: 'A presentation long enough to wrap beside a price',
      controlled: true,
      rx: true,
      restricted: true,
      lasa: true,
      highAlert: true,
      coldChain: true,
    };
    render(<CounterCartPanel cart={value} state="ready" onRetry={vi.fn()} now={NOW} />);
    const sale = screen.getByText(/A presentation long enough/);
    expect(sale.tagName).toBe('P');
    expect(sale).not.toHaveClass('truncate');
    expect(sale).not.toHaveTextContent('Controlled');
    for (const label of [
      'Controlled',
      'Prescription only',
      'Restricted',
      'Look-alike',
      'High alert',
      'Cold chain',
    ]) {
      const badge = screen.getByText(label);
      expect(badge.closest('p')).toBeNull();
      expect(badge.closest('[data-slot="status-pill"]')).toHaveClass('whitespace-nowrap');
    }
  });
});

const lots: CounterLotOption[] = [
  {
    inventoryLotId: 'lot-expired',
    batchNumber: 'OLD-1',
    expiresAt: inDays(-5),
    sellableUnits: 0,
    blockedBy: 'EXPIRED',
  },
  {
    inventoryLotId: 'lot-fefo',
    batchNumber: 'SOON-1',
    expiresAt: inDays(21),
    sellableUnits: 40,
    blockedBy: null,
  },
  {
    inventoryLotId: 'lot-later',
    batchNumber: 'LATE-1',
    expiresAt: inDays(500),
    sellableUnits: 100,
    blockedBy: null,
  },
];

function picker(overrides: Partial<CounterLotOverrideProps> = {}) {
  const props: CounterLotOverrideProps = {
    value: { inventoryLotId: null, reason: '' },
    lots,
    state: 'ready',
    now: NOW,
    onChange: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
  render(<CounterLotOverride {...props} />);
  return props;
}

describe('CounterLotOverride', () => {
  it('is closed until the operator asks to sell a different batch', () => {
    const props = picker({ value: null });
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sell a different batch' }));
    expect(props.onChange).toHaveBeenCalledWith({ inventoryLotId: null, reason: '' });
  });

  it('preselects the earliest sellable lot as FEFO and disables blocked lots', () => {
    picker();
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(3);
    const [expired, fefo, later] = radios as HTMLInputElement[];
    expect(expired).toBeDisabled();
    expect(expired!.closest('label')).toHaveTextContent('Expired');
    expect(fefo).toBeChecked();
    expect(fefo!.closest('label')).toHaveTextContent('Earliest expiry');
    expect(fefo!.closest('label')).toHaveTextContent('Near expiry · 20 d');
    expect(later).not.toBeChecked();
    expect(later!.closest('label')).not.toHaveTextContent('Near expiry');
    // No override chosen yet, so no reason is asked for.
    expect(screen.queryByLabelText('Override reason')).toBeNull();
  });

  it('choosing a later lot selects it as the override', () => {
    const props = picker();
    const [, , later] = screen.getAllByRole('radio');
    fireEvent.click(later!);
    expect(props.onChange).toHaveBeenLastCalledWith({ inventoryLotId: 'lot-later', reason: '' });
  });

  it('asks for a required reason once a non-FEFO lot is selected', () => {
    const props = picker({ value: { inventoryLotId: 'lot-later', reason: '' } });
    const reason = screen.getByLabelText('Override reason');
    expect(reason).toBeRequired();
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(reason, { target: { value: 'Customer asked for longer dating' } });
    expect(props.onChange).toHaveBeenLastCalledWith({
      inventoryLotId: 'lot-later',
      reason: 'Customer asked for longer dating',
    });
  });

  it('returning to the FEFO lot records no override', () => {
    const props = picker({ value: { inventoryLotId: 'lot-later', reason: 'x' } });
    const [, fefo] = screen.getAllByRole('radio');
    fireEvent.click(fefo!);
    expect(props.onChange).toHaveBeenLastCalledWith({ inventoryLotId: null, reason: 'x' });
  });

  it('Use earliest-expiry batch closes the override', () => {
    const props = picker({ value: { inventoryLotId: 'lot-later', reason: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use earliest-expiry batch' }));
    expect(props.onChange).toHaveBeenLastCalledWith(null);
  });

  it('applies the chosen batch and confirms which batch is on the line', () => {
    picker({ value: { inventoryLotId: 'lot-later', reason: '' } });
    expect(screen.getByRole('button', { name: /^Use batch/ })).toBeDisabled();
    cleanup();
    picker({ value: { inventoryLotId: 'lot-later', reason: 'Longer dating' } });
    fireEvent.click(screen.getByRole('button', { name: /^Use batch/ }));
    expect(screen.getByTestId('counter-lot-override-applied')).toHaveTextContent(
      'will be sold on this line'
    );
    expect(screen.getByTestId('counter-lot-override-applied')).toHaveTextContent('Longer dating');
    fireEvent.click(screen.getByRole('button', { name: 'Change batch' }));
    expect(screen.getAllByRole('radio')).toHaveLength(3);
  });

  it('surfaces a load failure with a retry', () => {
    const props = picker({ state: 'error', error: 'Batches unavailable.', lots: [] });
    expect(screen.getByRole('alert')).toHaveTextContent('Batches unavailable.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });
});

it('DEV-705 displays a loose tablet line with its quantity and exact price', () => {
  const value = cart([inDays(400)]);
  value.lines[0] = {
    ...value.lines[0]!,
    dosageForm: 'Tablet',
    saleUnit: 'UNIT',
    quantity: 1,
    canonicalUnits: 1,
    unitPriceMinor: 250,
    proRataCeilingMinor: 250,
    lineTotalMinor: 250,
  };
  render(<CounterCartPanel cart={value} state="ready" onRetry={vi.fn()} now={NOW} />);
  expect(screen.getByText('1 × tablet')).toBeVisible();
  expect(screen.getByText('1 tablet')).toBeVisible();
  const medicine = within(screen.getByRole('rowheader'));
  expect(medicine.getByText('Tablet · PKR 2.50 per tablet')).toBeVisible();
});

describe('DEV-977 bill states (Counter v2)', () => {
  it('starts an empty counter with a heading, the existing message and the keys to start', () => {
    render(
      <CounterCartPanel
        cart={null}
        state="idle"
        onRetry={vi.fn()}
        emptyHints={<span>F2 search</span>}
      />
    );
    expect(screen.getByRole('heading', { name: 'Start a bill' })).toBeInTheDocument();
    expect(
      screen.getByText('No bill is open. Search for a medicine and add a line to start one.')
    ).toBeInTheDocument();
    expect(screen.getByText('F2 search')).toBeInTheDocument();
    cleanup();
  });

  it('keeps the loading message announced while the bill skeleton shows', () => {
    const { container } = render(
      <CounterCartPanel cart={null} state="loading" onRetry={vi.fn()} />
    );
    expect(screen.getByRole('status')).toHaveTextContent('Loading the bill…');
    expect(container.querySelector('[aria-hidden="true"]')).not.toBeNull();
    cleanup();
  });
});

describe('DEV-977B (Counter v2, A1) quantity, unit and removal on the bill line', () => {
  const STRIP = {
    kind: 'STRIP' as const,
    packLevelId: 'pack-strip',
    levelLabel: 'STRIP',
    canonicalUnitsPerSaleUnit: 10,
  };
  const UNIT = {
    kind: 'UNIT' as const,
    packLevelId: 'pack-strip',
    levelLabel: 'UNIT',
    canonicalUnitsPerSaleUnit: 1,
  };
  function editable(overrides: Partial<CounterCart['lines'][number]> = {}): CounterCart {
    const base = cart([inDays(400)]);
    return {
      ...base,
      lines: [
        {
          ...base.lines[0]!,
          quantity: 2,
          canonicalUnits: 20,
          packLevelId: 'pack-strip',
          canonicalUnitsPerSaleUnit: 10,
          allocations: [{ ...base.lines[0]!.allocations[0]!, overridden: false }],
          ...overrides,
        },
      ],
    };
  }
  function renderLine(bill: CounterCart, disabled = false, options = [STRIP, UNIT]) {
    const controls = {
      disabled,
      unitOptions: vi.fn(() => options),
      onChange: vi.fn(),
      onRemove: vi.fn(),
    };
    render(
      <CounterCartPanel
        cart={bill}
        state="ready"
        onRetry={vi.fn()}
        now={NOW}
        lineControls={controls}
      />
    );
    return controls;
  }

  it('keeps the stepper, selected quantity and unit counts together in the quantity cell', () => {
    renderLine(editable({ quantity: 12, canonicalUnits: 120, lineTotalMinor: 30000 }));
    const quantity = within(screen.getAllByRole('cell')[1]!);
    expect(quantity.getByText('12 × strip')).toBeVisible();
    expect(quantity.getByText(/\b120 units$/)).toBeVisible();
    expect(quantity.getByRole('button', { name: '− Synthetic tablet' })).toBeVisible();
    expect(quantity.getByRole('button', { name: '+ Synthetic tablet' })).toBeVisible();
    const input = quantity.getByLabelText('Quantity: Synthetic tablet');
    expect(input).toHaveValue('12');
    input.focus();
    expect(input).toHaveSelection('12');
    cleanup();
  });

  it.each([
    [10, 'Not sold loose. The smallest sellable size is one pack.'],
    [1, 'One pack contains one unit.'],
  ] as const)(
    'explains a reopened whole pack of %i without cached search options',
    (size, note) => {
      const bill = editable({
        saleUnit: 'PACK',
        wholePackOnly: true,
        canonicalUnitsPerSaleUnit: size,
        canonicalUnits: size * 2,
      });
      renderLine(bill, false, []);
      expect(screen.getByText(note)).toBeVisible();
      cleanup();
    }
  );

  it('steps the quantity up and down on the line, keeping its unit', () => {
    const controls = renderLine(editable());
    fireEvent.click(screen.getByRole('button', { name: '+ Synthetic tablet' }));
    expect(controls.onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ saleLineId: 'line-a' }),
      { kind: 'STRIP', packLevelId: 'pack-strip', canonicalUnitsPerSaleUnit: 10, quantity: 3 }
    );
    fireEvent.click(screen.getByRole('button', { name: '− Synthetic tablet' }));
    expect(controls.onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ saleLineId: 'line-a' }),
      expect.objectContaining({ quantity: 1 })
    );
    expect(controls.onRemove).not.toHaveBeenCalled();
    cleanup();
  });

  it.each(['', '0', '-2', '1.5', '12a', '1e2', ' 12', '12345', '00001'])(
    'rejects a malformed or oversized quantity "%s" without converting it to a sale',
    (value) => {
      const controls = renderLine(editable());
      const input = screen.getByLabelText('Quantity: Synthetic tablet');
      fireEvent.change(input, { target: { value } });
      expect(input).toHaveValue(value);
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input);
      expect(input).toHaveValue('2');
      expect(input).toHaveAccessibleDescription(/Quantity unchanged/);
      expect(screen.getByRole('alert')).toHaveTextContent('1 to 9999');
      expect(controls.onChange).not.toHaveBeenCalled();
      expect(controls.onRemove).not.toHaveBeenCalled();
      cleanup();
    }
  );

  it('keeps the recorded quantity until confirmed and never repeats Enter on blur', () => {
    const controls = renderLine(editable({ quantity: 1, canonicalUnits: 10 }));
    const input = screen.getByLabelText('Quantity: Synthetic tablet');
    fireEvent.change(input, { target: { value: '12' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveValue('1');
    fireEvent.blur(input);
    expect(controls.onChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ saleLineId: 'line-a' }),
      { kind: 'STRIP', packLevelId: 'pack-strip', canonicalUnitsPerSaleUnit: 10, quantity: 12 }
    );
    // At one, minus still takes the line off the bill.
    fireEvent.click(screen.getByRole('button', { name: '− Synthetic tablet' }));
    expect(controls.onRemove).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('validates on blur, clears errors on edit, and cancels an unfinished change on Escape', () => {
    const controls = renderLine(editable());
    const input = screen.getByLabelText('Quantity: Synthetic tablet');
    fireEvent.change(input, { target: { value: '1.5' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('2');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(input, { target: { value: '3' } });
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(input).toHaveValue('2');
    expect(controls.onChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '9999' } });
    fireEvent.blur(input);
    expect(controls.onChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ saleLineId: 'line-a' }),
      expect.objectContaining({ quantity: 9999 })
    );
    expect(input).toHaveValue('2');
    cleanup();
  });

  it('switches the unit on the line and removes it with its own button', () => {
    const controls = renderLine(editable());
    const units = screen.getByRole('radiogroup', { name: 'Sold as: Synthetic tablet' });
    expect(within(units).getByRole('radio', { name: 'Strip' })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    fireEvent.click(within(units).getByRole('radio', { name: 'Unit' }));
    expect(controls.onChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ saleLineId: 'line-a' }),
      { kind: 'UNIT', packLevelId: 'pack-strip', canonicalUnitsPerSaleUnit: 1, quantity: 2 }
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic tablet' }));
    expect(controls.onRemove).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it.each([
    ['controlled', { controlled: true }],
    ['prescription', { prescriptionLineId: 'rx-line' }],
    ['emergency supply', { emergencySupply: true }],
    ['prepaid tier', { tierDiscountMinor: 100, discountMinor: 100 }],
  ] as const)('offers no change or removal on a %s line', (_, overrides) => {
    renderLine(editable(overrides));
    expect(screen.queryByRole('button', { name: /Synthetic tablet/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Quantity: Synthetic tablet')).not.toBeInTheDocument();
    cleanup();
  });

  it.each<[string, Partial<CounterCart['lines'][number]>]>([
    ['manual discount', { discountMinor: 200 }],
    [
      'batch override',
      {
        allocations: [
          {
            inventoryLotId: 'lot-x',
            batchNumber: 'B-X',
            expiresAt: inDays(500),
            canonicalUnits: 20,
            stockLocationCode: null,
            overridden: true,
          },
        ],
      },
    ],
  ])('offers only removal on a line with a %s', (_, overrides) => {
    const controls = renderLine(editable(overrides));
    expect(screen.queryByLabelText('Quantity: Synthetic tablet')).not.toBeInTheDocument();
    expect(screen.getByText(/remove it and add it again to change it/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic tablet' }));
    expect(controls.onRemove).toHaveBeenCalledTimes(1);
    cleanup();
  });

  describe('cart allocation evidence', () => {
    function draw(batch: string, expiresAt: string | null, overridden = false) {
      return {
        inventoryLotId: batch,
        batchNumber: batch,
        expiresAt,
        canonicalUnits: 10,
        stockLocationCode: 'STORE-1',
        overridden,
      };
    }

    function expectNoEdits() {
      expect(screen.queryByLabelText('Quantity: Synthetic tablet')).toBeNull();
      expect(screen.queryByRole('radiogroup', { name: 'Sold as: Synthetic tablet' })).toBeNull();
    }

    it('keeps an automatic split editable and labels only the earliest draw', () => {
      const allocations = [draw('Later', inDays(500)), draw('First', inDays(400))];
      const controls = renderLine(editable({ allocations }));
      const [later, first] = screen.getAllByRole('listitem');
      expect(later).toHaveTextContent('Batch Later');
      expect(later).not.toHaveTextContent('Earliest expiry');
      expect(within(first!).getByText('Earliest expiry')).toHaveAttribute('data-tone', 'neutral');
      expect(screen.queryByText('Batch override')).toBeNull();
      expect(screen.getByRole('radiogroup', { name: 'Sold as: Synthetic tablet' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: '+ Synthetic tablet' }));
      expect(controls.onChange).toHaveBeenCalledWith(
        expect.objectContaining({ saleLineId: 'line-a' }),
        expect.objectContaining({ quantity: 3 })
      );
    });

    it('marks tied known expiries but never an undated draw', () => {
      const allocations = [draw('Undated', null), draw('A', inDays(400)), draw('B', inDays(400))];
      renderLine(editable({ allocations, quantity: 3, canonicalUnits: 30 }));
      const [undated, a, b] = screen.getAllByRole('listitem');
      expect(undated).not.toHaveTextContent('Earliest expiry');
      expect(a).toHaveTextContent('Earliest expiry');
      expect(b).toHaveTextContent('Earliest expiry');
      expect(screen.queryByText('Batch override')).toBeNull();
    });

    it('shows no earliest badge for retail no-expiry and undated stock', () => {
      const allocations = [
        draw('Retail item', NON_DRUG_NO_EXPIRY.toISOString()),
        draw('Undated', null),
      ];
      renderLine(editable({ allocations }));
      expect(screen.getByText('No expiry')).toBeVisible();
      expect(screen.getByText('Expiry not recorded')).toBeVisible();
      expect(screen.queryAllByText('Earliest expiry')).toHaveLength(0);
      expect(screen.queryByText('Batch override')).toBeNull();
    });

    it('marks only the selected lot when an override needs an automatic remainder', () => {
      const allocations = [draw('Chosen', null, true), draw('Remainder', inDays(400))];
      const controls = renderLine(editable({ allocations }));
      const [chosen, remainder] = screen.getAllByRole('listitem');
      expect(within(chosen!).getByText('Batch override')).toHaveAttribute('data-tone', 'warning');
      expect(remainder).not.toHaveTextContent('Batch override');
      expect(remainder).toHaveTextContent('Earliest expiry');
      expectNoEdits();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic tablet' }));
      expect(controls.onRemove).toHaveBeenCalledOnce();
    });

    it('withholds selection badges and edits when evidence is unresolved', () => {
      const allocations = [draw('A', inDays(31)), draw('B', inDays(400))];
      const controls = renderLine(editable({ allocations, batchSelectionUnverified: true }));
      expect(screen.queryByText('Earliest expiry')).toBeNull();
      expect(screen.queryByText('Batch override')).toBeNull();
      expect(screen.getByText('Near expiry · 30 d')).toBeVisible();
      expectNoEdits();
      expect(screen.queryByText(/was approved/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic tablet' }));
      expect(controls.onRemove).toHaveBeenCalledOnce();
    });

    it('allows only removal after a failed pack check', () => {
      const controls = renderLine(editable({ packCheckBlocked: true }));
      expectNoEdits();
      expect(screen.queryByText(/was approved/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic tablet' }));
      expect(controls.onRemove).toHaveBeenCalledOnce();
    });

    it.each([false, true])('locks a sold serial with override %s', (overridden) => {
      const bill = editable({
        saleUnit: 'PACK',
        quantity: 1,
        canonicalUnits: 10,
        allocations: [draw('Serial', inDays(400), overridden)],
        hasSoldPackSerial: true,
        packCheckBlocked: overridden,
      });
      renderLine(bill);
      expectNoEdits();
      expect(screen.queryByRole('button', { name: 'Remove Synthetic tablet' })).toBeNull();
      expect(screen.queryByText(/remove it and add it again/)).toBeNull();
      const badge = screen.getByText(overridden ? 'Batch override' : 'Earliest expiry');
      expect(badge).toHaveAttribute('data-tone', overridden ? 'warning' : 'neutral');
    });
  });

  it('keeps a promotion line changeable: the server prices it again', () => {
    renderLine(editable({ discountMinor: 200, promotionName: 'Two for one' }));
    expect(screen.getByLabelText('Quantity: Synthetic tablet')).toBeInTheDocument();
    cleanup();
  });

  it('disables every line control while changes are not allowed', () => {
    const controls = renderLine(editable(), true);
    for (const name of ['+ Synthetic tablet', '− Synthetic tablet', 'Remove Synthetic tablet'])
      expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.getByLabelText('Quantity: Synthetic tablet')).toBeDisabled();
    expect(controls.onChange).not.toHaveBeenCalled();
    cleanup();
  });

  it.each(['COMPLETED', 'VOID', 'HELD', 'QUOTATION'])(
    'shows only the recorded line on a %s bill even when passed enabled controls',
    (status) => {
      const bill = editable({ lineTotalMinor: 5000 });
      bill.status = status;
      bill.totals = {
        grossMinor: 5000,
        discountMinor: 0,
        netMinor: 5000,
        tenderedMinor: status === 'COMPLETED' ? 5000 : 0,
      };
      renderLine(bill);
      expect(screen.getByText('2 × strip')).toBeVisible();
      expect(screen.getByText('20 units')).toBeVisible();
      expect(screen.getByRole('cell', { name: '50.00' })).toBeVisible();
      expect(screen.queryByLabelText('Quantity: Synthetic tablet')).toBeNull();
      expect(screen.queryByRole('radiogroup')).toBeNull();
      expect(screen.queryByRole('button', { name: /Synthetic tablet/ })).toBeNull();
      cleanup();
    }
  );

  it('stays read-only without line controls', () => {
    render(<CounterCartPanel cart={editable()} state="ready" onRetry={vi.fn()} now={NOW} />);
    expect(screen.queryByRole('button', { name: /Synthetic tablet/ })).not.toBeInTheDocument();
    cleanup();
  });
});
