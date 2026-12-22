import { fireEvent, render, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { describe, expect, it, vi } from 'vitest';

import { CounterUnitToggle } from './counter-unit-toggle';
import {
  previewSaleLine,
  saleUnitOptions,
  type PackLevelNode,
  type SaleUnitKind,
} from '@/lib/pharmacy/counter-pricing';

const PACK_LEVELS: PackLevelNode[] = [
  { id: 'box', level: 'BOX', parentPackLevelId: null, unitsPerParent: 1 },
  { id: 'strip', level: 'STRIP', parentPackLevelId: 'box', unitsPerParent: 10 },
  { id: 'unit', level: 'UNIT', parentPackLevelId: 'strip', unitsPerParent: 10 },
];

const OPTIONS = saleUnitOptions({
  packLevels: PACK_LEVELS,
  rootPackLevelId: 'box',
  unitsPerPack: 100,
});

function previewFor(kind: SaleUnitKind, quantity: number, availableUnits = 500) {
  return previewSaleLine({
    option: OPTIONS.find((option) => option.kind === kind)!,
    quantity,
    printedMrpMinor: 25_000,
    unitsPerPack: 100,
    availableUnits,
  });
}

function renderToggle(overrides: Partial<React.ComponentProps<typeof CounterUnitToggle>> = {}) {
  const props = {
    options: OPTIONS,
    onHandUnits: 500,
    selected: 'STRIP' as SaleUnitKind | null,
    quantity: '2',
    preview: previewFor('STRIP', 2),
    onSelect: vi.fn(),
    onQuantityChange: vi.fn(),
    ...overrides,
  };
  render(<CounterUnitToggle {...props} />);
  return props;
}

describe('CounterUnitToggle (POS-03)', () => {
  it('keys a standalone pack and its loose unit apart when they share a pack level', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const standalone = saleUnitOptions({
      packLevels: [{ id: 'flat', level: 'STRIP', parentPackLevelId: null, unitsPerParent: 10 }],
      rootPackLevelId: 'flat',
      unitsPerPack: 10,
    });
    const props = {
      onHandUnits: 500,
      selected: 'UNIT' as SaleUnitKind | null,
      quantity: '1',
      preview: null,
      onSelect: vi.fn(),
      onQuantityChange: vi.fn(),
    };
    const view = render(<CounterUnitToggle {...props} options={standalone} />);
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    view.rerender(<CounterUnitToggle {...props} options={OPTIONS} />);
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    errors.mockRestore();
  });

  it('renders one radio per sale unit the lot actually supports', () => {
    renderToggle();
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(screen.getByRole('radio', { name: /Pack/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /Strip/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /Unit/ })).toBeTruthy();
  });

  it('marks only the selected unit as checked', () => {
    renderToggle({ selected: 'PACK' });
    expect(screen.getByRole('radio', { name: /Pack/ }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: /Strip/ }).getAttribute('aria-checked')).toBe('false');
  });

  it('shows the canonical units each sale unit contains', () => {
    renderToggle();
    expect(screen.getByRole('radio', { name: /Pack/ }).textContent).toContain('100 units');
    expect(screen.getByRole('radio', { name: /Strip/ }).textContent).toContain('10 units');
    expect(screen.getByRole('radio', { name: /Unit/ }).textContent).toContain('1 units');
  });

  it('reports the selected unit on click', () => {
    const props = renderToggle();
    fireEvent.click(screen.getByRole('radio', { name: /Pack/ }));
    expect(props.onSelect).toHaveBeenCalledWith('PACK');
  });

  it('moves between units with the arrow keys and wraps at both ends', () => {
    const props = renderToggle({ selected: 'STRIP' });
    fireEvent.keyDown(screen.getByRole('radio', { name: /Strip/ }), { key: 'ArrowRight' });
    expect(props.onSelect).toHaveBeenLastCalledWith('UNIT');

    fireEvent.keyDown(screen.getByRole('radio', { name: /Pack/ }), { key: 'ArrowLeft' });
    expect(props.onSelect).toHaveBeenLastCalledWith('UNIT');

    fireEvent.keyDown(screen.getByRole('radio', { name: /Unit/ }), { key: 'ArrowRight' });
    expect(props.onSelect).toHaveBeenLastCalledWith('PACK');
  });

  it('keeps exactly one tab stop in the group', () => {
    renderToggle({ selected: 'STRIP' });
    const tabbable = screen
      .getAllByRole('radio')
      .filter((radio) => radio.getAttribute('tabindex') === '0');
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]!.textContent).toContain('Strip');
  });

  it('shows the keyboard chord beside each unit when one is supplied', () => {
    renderToggle({
      chordFor: (kind) => (kind === 'PACK' ? 'F3' : kind === 'STRIP' ? 'F4' : 'F5'),
    });
    expect(screen.getByRole('radio', { name: /Pack/ }).textContent).toContain('F3');
    expect(screen.getByRole('radio', { name: /Unit/ }).textContent).toContain('F5');
  });

  it('previews the exact quantity and price for the staged line', () => {
    renderToggle({ selected: 'STRIP', quantity: '3', preview: previewFor('STRIP', 3) });
    // 3 strips × 10 = 30 canonical units at 25.00 per strip = 75.00.
    expect(screen.getByText('30')).toBeTruthy();
    expect(screen.getByText('75.00')).toBeTruthy();
  });

  it('shows the pro-rata ceiling beside the derived unit price', () => {
    renderToggle({ selected: 'UNIT', quantity: '1', preview: previewFor('UNIT', 1) });
    const preview = previewFor('UNIT', 1);
    expect(preview.unitPriceMinor).toBeLessThanOrEqual(preview.proRataCeilingMinor);
    expect(screen.getByText('Pro-rata ceiling')).toBeTruthy();
  });

  it('counts overstock in boxes, not canonical units, with a correct plural', () => {
    renderToggle({ selected: 'PACK', quantity: '5', preview: previewFor('PACK', 5, 250) });
    expect(screen.getByRole('alert').textContent).toContain('Only 2 boxes on hand');
  });

  it('reports a shortfall instead of quietly allowing an unfillable line', () => {
    renderToggle({ selected: 'PACK', quantity: '2', preview: previewFor('PACK', 2, 150) });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Short by 50 units');
    expect(alert.textContent).toContain('Only 1 box on hand');
    expect(alert.textContent).not.toContain('safe units');
    expect(screen.getByLabelText('Quantity').getAttribute('aria-invalid')).toBe('true');
  });

  it('counts missing boxes separately from the capsules available across the branch', () => {
    renderToggle({
      selected: 'PACK',
      quantity: '3',
      dosageForm: 'Capsule',
      onHandUnits: 100,
      preview: previewFor('PACK', 3, 100),
      branchShortfallUnits: 151,
      inline: true,
      deferPrice: true,
    });
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Short by 2 boxes')).toHaveAttribute('data-tone', 'warning');
    expect(alert).toHaveTextContent(
      'Only 1 box on hand. 300 capsules requested, 149 available across the branch.'
    );
    expect(screen.getByLabelText('Quantity')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Check in Cart')).toBeInTheDocument();
  });

  it('uses strips for the selected size and generic units for an unknown dosage form', () => {
    renderToggle({
      selected: 'STRIP',
      quantity: '4',
      onHandUnits: 22,
      preview: previewFor('STRIP', 4, 20),
      branchShortfallUnits: 18,
    });
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Short by 2 strips')).toBeInTheDocument();
    expect(alert).toHaveTextContent(
      'Only 2 strips on hand. 40 units requested, 22 available across the branch.'
    );
  });

  it('keeps the canonical count when the pack and branch shortfalls agree', () => {
    renderToggle({
      selected: 'PACK',
      quantity: '3',
      onHandUnits: 100,
      preview: previewFor('PACK', 3, 100),
      branchShortfallUnits: 200,
    });
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Short by 200 units')).toBeInTheDocument();
    expect(alert).toHaveTextContent(
      'Only 1 box on hand. Reduce the quantity or record the shortage.'
    );
    expect(alert).not.toHaveTextContent('across the branch');
  });

  it('uses the singular for a one-unit shortage', () => {
    renderToggle({
      selected: 'UNIT',
      quantity: '2',
      onHandUnits: 1,
      preview: previewFor('UNIT', 2, 1),
      branchShortfallUnits: 1,
    });
    expect(within(screen.getByRole('alert')).getByText('Short by 1 unit')).toBeInTheDocument();
  });

  it('confirms coverage when the branch can fill the line', () => {
    renderToggle({ selected: 'STRIP', quantity: '2', preview: previewFor('STRIP', 2, 500) });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/Covered · 500 units on hand/)).toBeTruthy();
  });

  it('keeps the typed quantity text so the field can be cleared before replacement', () => {
    const props = renderToggle();
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '' } });
    expect(props.onQuantityChange).toHaveBeenLastCalledWith('');

    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '0' } });
    expect(props.onQuantityChange).toHaveBeenLastCalledWith('0');

    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '7' } });
    expect(props.onQuantityChange).toHaveBeenLastCalledWith('7');
  });

  it('starts the stepper at one from an empty draft', () => {
    const props = renderToggle({ quantity: '', preview: null });
    expect(screen.getByLabelText('Quantity')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Decrease quantity' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Increase quantity' }));
    expect(props.onQuantityChange).toHaveBeenCalledExactlyOnceWith('1');
  });

  it('steps a typed quantity numerically rather than appending to its text', () => {
    const props = renderToggle({ quantity: '8', preview: previewFor('STRIP', 8) });
    fireEvent.click(screen.getByRole('button', { name: 'Increase quantity' }));
    expect(props.onQuantityChange).toHaveBeenLastCalledWith('9');
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }));
    expect(props.onQuantityChange).toHaveBeenLastCalledWith('7');
  });

  it('provides 44px touch targets for every quantity stepper control', () => {
    renderToggle();
    expect(screen.getByRole('button', { name: 'Decrease quantity' })).toHaveClass('size-11');
    expect(screen.getByLabelText('Quantity')).toHaveClass('h-11');
    expect(screen.getByRole('button', { name: 'Increase quantity' })).toHaveClass('size-11');
  });

  it('disables every control when the counter is busy', () => {
    renderToggle({ disabled: true });
    for (const radio of screen.getAllByRole('radio')) {
      expect((radio as HTMLButtonElement).disabled).toBe(true);
    }
    expect((screen.getByLabelText('Quantity') as HTMLInputElement).disabled).toBe(true);
  });

  it('explains itself when the lot has no priceable sale unit', () => {
    renderToggle({ options: [], selected: null, preview: null });
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    expect(screen.getByRole('status').textContent).toContain('No sale unit is available');
    expect(screen.getByRole('status')).toHaveTextContent('pack hierarchy does not match');
    expect(screen.getByRole('status')).not.toHaveTextContent('Out of stock');
  });

  it.each([false, true])(
    'explains exhausted stock without a pack warning (inline: %s)',
    (inline) => {
      renderToggle({ options: [], onHandUnits: 0, selected: null, preview: null, inline });
      expect(screen.getByRole('status')).toHaveTextContent('Out of stock');
      expect(screen.getByRole('status')).toHaveTextContent('Capture as unfulfilled demand');
      expect(screen.getByRole('status')).not.toHaveTextContent('pack hierarchy');
      expect(screen.queryAllByRole('radio')).toHaveLength(0);
      expect(screen.queryByLabelText('Quantity')).not.toBeInTheDocument();
    }
  );

  it('wraps the inline price preview instead of using fixed columns that overlap the Add button', () => {
    renderToggle({ inline: true });
    const preview = screen.getByText('Unit price').closest('dl')!;
    expect(preview.className).toContain('flex-wrap');
    expect(preview.className).toContain('min-w-0');
    expect(preview.className).not.toContain('grid-cols-3');
    expect(preview.parentElement!.className).toContain('flex-wrap');
  });

  it.each([
    ['covered, in columns', { preview: previewFor('STRIP', 2, 500) }],
    ['covered, inline', { inline: true, preview: previewFor('STRIP', 2, 500) }],
    ['short, in columns', { selected: 'PACK' as const, preview: previewFor('PACK', 2, 150) }],
    [
      'short, inline',
      { inline: true, selected: 'PACK' as const, preview: previewFor('PACK', 2, 150) },
    ],
  ])('DEV-930 keeps the %s price preview a valid description list', async (_case, props) => {
    renderToggle(props);
    const preview = screen.getByText('Unit price').closest('dl')!;
    const result = await axe.run(preview, {
      runOnly: { type: 'rule', values: ['definition-list', 'dlitem'] },
    });
    expect(result.violations).toEqual([]);
    expect(within(preview).getByText('Stock').tagName).toBe('DT');
  });
});

it('DEV-705 moves keyboard focus with the radio selection so consecutive arrows traverse units', () => {
  const props = renderToggle({ selected: 'STRIP' });
  screen.getByRole('radio', { name: /Strip/ }).focus();
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(props.onSelect).toHaveBeenLastCalledWith('UNIT');
  expect(screen.getByRole('radio', { name: /Unit/ })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(props.onSelect).toHaveBeenLastCalledWith('PACK');
  expect(screen.getByRole('radio', { name: /Pack/ })).toHaveFocus();
});

it.each([
  ['an empty quantity', { quantity: '', preview: null }],
  ['a quantity above safe stock', { quantity: '9', preview: previewFor('STRIP', 9, 5) }],
])('DEV-705 hands Enter in quantity to the add handler for %s', (_case, props) => {
  const onSubmit = vi.fn();
  renderToggle({ ...props, onSubmit });
  fireEvent.keyDown(screen.getByLabelText('Quantity'), { key: 'Enter' });
  expect(onSubmit).toHaveBeenCalledOnce();
});

describe('DEV-633 quantity input', () => {
  it('exposes its focus ref and shortcut marker and submits only plain Enter', () => {
    const ref = { current: null as HTMLInputElement | null };
    const onSubmit = vi.fn();
    renderToggle({ quantityRef: ref, onSubmit });
    const input = screen.getByLabelText('Quantity');
    expect(ref.current).toBe(input);
    expect(input).toHaveAttribute('data-counter-quantity');
    for (const event of [
      { key: '2' },
      { key: 'Backspace' },
      { key: 'ArrowLeft' },
      { key: 'Enter', shiftKey: true },
      { key: 'Enter', ctrlKey: true },
      { key: 'Enter', altKey: true },
      { key: 'Enter', metaKey: true },
      { key: 'Enter', isComposing: true },
    ])
      expect(fireEvent.keyDown(input, event)).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
