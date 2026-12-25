import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MedicinePackField } from './medicine-pack-field';
import { ProgressiveLines } from './progressive-lines';

const query = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ client: { pharmacyPurchasing: { medicineOptions: { query } } } }),
  },
}));

function openPicker({ selected = false, paged = true } = {}) {
  const submit = vi.fn();
  const selector = (
    <MedicinePackField
      name="medicineId-0"
      label="Line 1 — medicine and pack"
      notice={null}
      initialCount={paged ? 24 : 2}
      options={[
        { value: 'one|box|10', label: 'Medicine one — BOX', brandName: 'Acme' },
        { value: 'one|strip|5', label: 'Medicine one — STRIP', brandName: 'Acme' },
        { value: 'two|box|20', label: 'Medicine two — BOX', brandName: 'Other' },
      ]}
      defaultValue={selected ? 'one|box|10' : undefined}
      hasMoreMedicines={paged}
    />
  );
  const fields = <input aria-label="Packs" name="quantityPacks-0" />;
  render(
    <form aria-label="Requisition" onSubmit={submit}>
      <ProgressiveLines lines={[{ selector, fields, selected }]} />
    </form>
  );
  const form = screen.getByRole('form') as HTMLFormElement;
  const pack = screen.getByRole('combobox', { name: 'Line 1 — medicine and pack' });
  act(() => pack.focus());
  return {
    pack,
    submit,
    quantity: screen.getByLabelText('Packs'),
    type: (value: string) => fireEvent.change(pack, { target: { value } }),
    data: () => new FormData(form),
    reset: () => form.reset(),
  };
}

function result(id: string) {
  const pack = {
    packLevelId: 'strip',
    level: 'STRIP',
    canonicalUnitsPerPack: 8,
    conversionLabel: '8 units',
  };
  return {
    medicines: [{ id, productName: id, packs: [pack] }],
    hasMore: false,
  };
}

async function tick(ms = 250) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('purchase pack picker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    query.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('searches in one field after two trimmed characters and commits only a clicked pack', async () => {
    query.mockResolvedValueOnce(result('Amoxicillin'));
    const { pack, type, data, quantity, submit } = openPicker();
    expect(pack).toBeVisible();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    type(' A ');
    await tick();
    type(' Am ');
    await tick(249);
    expect(query).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(pack, { key: 'Enter' })).toBe(false);
    await tick(1);
    expect(query).toHaveBeenCalledExactlyOnceWith({ term: 'Am', offset: 0 });
    expect(data().getAll('medicineId-0')).toEqual(['']);
    expect(quantity).not.toBeVisible();

    fireEvent.click(screen.getByRole('option', { name: /Amoxicillin.*STRIP.*8 units/ }));
    expect(quantity).toBeVisible();
    fireEvent.change(quantity, { target: { value: '6' } });
    expect([...data()]).toEqual([
      ['medicineId-0', 'Amoxicillin|strip|8'],
      ['quantityPacks-0', '6'],
    ]);
    expect(pack).toHaveAttribute('aria-expanded', 'false');
    expect(submit).not.toHaveBeenCalled();
  });

  it('filters a small catalogue by brand and replaces the chosen pack without a request', async () => {
    const { type, data, quantity } = openPicker({ paged: false, selected: true });
    fireEvent.change(quantity, { target: { value: '4' } });
    type(' ACME ');
    await tick();
    expect(query).not.toHaveBeenCalled();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.getByRole('option', { name: /Medicine one — BOX/ })).toBeVisible();
    fireEvent.click(screen.getByRole('option', { name: /Medicine one — STRIP/ }));
    expect(data().getAll('medicineId-0')).toEqual(['one|strip|5']);
    expect(quantity).toHaveValue('4');
  });

  it('clears the chosen pack and pending search after a successful form reset', async () => {
    const { pack, type, data, reset, quantity } = openPicker({ paged: false });
    type('Acme');
    fireEvent.click(screen.getByRole('option', { name: /Medicine one — STRIP/ }));
    expect(quantity).toBeVisible();
    type('Other');
    act(() => reset());
    await tick();
    expect(pack).toHaveValue('');
    expect(pack).toHaveAttribute('aria-expanded', 'false');
    expect(data().getAll('medicineId-0')).toEqual(['']);
    expect(quantity).not.toBeVisible();
  });

  it('ignores a late response and selects the current result by keyboard without submitting', async () => {
    const old = Promise.withResolvers<ReturnType<typeof result>>();
    query.mockReturnValueOnce(old.promise).mockResolvedValueOnce(result('latest'));
    const { pack, type, data, submit } = openPicker();
    type('old');
    await tick();
    type('latest');
    await tick();
    await act(async () => old.resolve(result('old')));
    expect(screen.queryByRole('option', { name: /old/ })).toBeNull();
    const current = screen.getByRole('option', { name: /latest/ });
    fireEvent.keyDown(pack, { key: 'ArrowDown' });
    expect(pack).toHaveAttribute('aria-activedescendant', current.id);
    expect(fireEvent.keyDown(pack, { key: 'Enter' })).toBe(false);
    expect(data().getAll('medicineId-0')).toEqual(['latest|strip|8']);
    expect(submit).not.toHaveBeenCalled();
  });

  it('preserves a pack through retry and no matches, cancels editing on Escape and clears explicitly', async () => {
    query.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      medicines: [],
      hasMore: false,
    });
    const { pack, type, data, quantity, submit } = openPicker({ selected: true });
    fireEvent.change(quantity, { target: { value: '6' } });
    type('unknown');
    await tick();
    expect(data().get('medicineId-0')).toBe('one|box|10');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await tick();
    expect(query).toHaveBeenLastCalledWith({ term: 'unknown', offset: 0 });
    expect(screen.getByRole('status')).toHaveTextContent(/no matching medicines/i);
    fireEvent.keyDown(pack, { key: 'Escape' });
    expect(pack).toHaveValue('Medicine one — BOX');
    expect(data().getAll('medicineId-0')).toEqual(['one|box|10']);
    expect(quantity).toHaveValue('6');
    fireEvent.click(screen.getByRole('button', { name: /clear/i }));
    expect(data().getAll('medicineId-0')).toEqual(['']);
    expect(quantity).not.toBeVisible();
    expect(submit).not.toHaveBeenCalled();
  });

  it('pages search results in both directions with the same term and no form submit', async () => {
    const first = {
      medicines: Array.from({ length: 24 }, (_, i) => result(`brand ${i + 1}`).medicines[0]),
      hasMore: true,
    };
    query
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(result('brand 25'))
      .mockResolvedValueOnce(first);
    const { type, submit } = openPicker();
    type(' brand ');
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Next medicines' }));
    await tick();
    expect(query).toHaveBeenLastCalledWith({ term: 'brand', offset: 24 });
    expect(screen.getByRole('option', { name: /brand 25/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Previous medicines' }));
    await tick();
    expect(query).toHaveBeenLastCalledWith({ term: 'brand', offset: 0 });
    expect(screen.getByRole('option', { name: /brand 1\b/ })).toBeVisible();
    expect(submit).not.toHaveBeenCalled();
  });
});
