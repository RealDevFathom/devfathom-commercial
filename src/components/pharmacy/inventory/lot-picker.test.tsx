import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOT_LOOKUP_DEBOUNCE_MS, LOT_PICKER_RESULT_CAP, LotPicker } from './lot-picker';

const initial = [{ value: 'lot-1:loc', label: 'Alpha · B1 · Main' }];
const deep = [{ value: 'lot-9000:loc', label: 'Omega · B9000 · Main' }];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const mount = (lookup = vi.fn().mockResolvedValue(deep)) => {
  render(
    <LotPicker
      className="select"
      initialOptions={initial}
      label="Lot"
      lookup={lookup}
      name="position"
      searchLabel="Search lots to count"
    />
  );
  return lookup;
};
const type = (value: string) =>
  fireEvent.change(screen.getByLabelText('Search lots to count'), { target: { value } });
const nativeSelect = () => document.querySelector<HTMLSelectElement>('select[name="position"]')!;
const labels = () => Array.from(nativeSelect().options, (option) => option.textContent);
const settle = () => act(() => vi.advanceTimersByTimeAsync(LOT_LOOKUP_DEBOUNCE_MS));

describe('LotPicker', () => {
  it('opens on the lots in view without asking the server', () => {
    const lookup = mount();
    expect(labels()).toContain('Alpha · B1 · Main');
    expect(nativeSelect().querySelector('option[value="lot-1:loc"]')).not.toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('asks the server once after typing stops, and offers the lots it returns', async () => {
    const lookup = mount();
    type('Om');
    type('Omega');
    await act(() => vi.advanceTimersByTimeAsync(LOT_LOOKUP_DEBOUNCE_MS - 1));
    expect(lookup).not.toHaveBeenCalled();
    await settle();
    expect(lookup).toHaveBeenCalledExactlyOnceWith('Omega');
    expect(labels()).toContain('Omega · B9000 · Main');
    expect(nativeSelect().querySelector('option[value="lot-9000:loc"]')).not.toBeNull();
    expect(screen.getByText('1 match')).toBeVisible();
    expect(document.querySelector('select[name="position"]')).toHaveValue('lot-9000:loc');
  });

  it('says so when nothing matches, and returns to the lots in view when cleared', async () => {
    const lookup = mount(vi.fn().mockResolvedValue([]));
    type('zzz');
    await settle();
    expect(screen.getByText('No lots match.')).toBeVisible();
    type('');
    await settle();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(labels()).toContain('Alpha · B1 · Main');
    expect(screen.queryByText('No lots match.')).not.toBeInTheDocument();
  });

  it('keeps the chosen lot while the term changes', async () => {
    mount(
      vi
        .fn()
        .mockResolvedValueOnce(deep)
        .mockResolvedValueOnce([{ value: 'lot-2:loc', label: 'Beta · B2 · Main' }])
    );
    type('Omega');
    await settle();
    fireEvent.change(document.querySelector('select[name="position"]')!, {
      target: { value: 'lot-9000:loc' },
    });
    type('Beta');
    await settle();
    expect(labels()).toContain('Omega · B9000 · Main');
    expect(document.querySelector('select[name="position"]')).toHaveValue('lot-9000:loc');
  });

  it('reports a failed lookup and keeps the lots it has', async () => {
    mount(vi.fn().mockRejectedValue(new Error('offline')));
    type('Omega');
    await settle();
    expect(screen.getByText('Could not search lots. Try again.')).toBeVisible();
    expect(labels()).toContain('Alpha · B1 · Main');
  });

  it('ignores a slow answer to an older search', async () => {
    let first!: (value: typeof deep) => void;
    const lookup = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (first = resolve)))
      .mockResolvedValueOnce([{ value: 'lot-2:loc', label: 'Beta · B2 · Main' }]);
    mount(lookup);
    type('Om');
    await settle();
    type('Be');
    await settle();
    await act(async () => first(deep));
    expect(labels()).toContain('Beta · B2 · Main');
    expect(labels()).not.toContain('Omega · B9000 · Main');
  });

  it('says so, plainly, when the 20-result cap is reached', async () => {
    const many = Array.from({ length: LOT_PICKER_RESULT_CAP }, (_, index) => ({
      value: `lot-${index}:loc`,
      label: `Lot ${index}`,
    }));
    mount(vi.fn().mockResolvedValue(many));
    type('Lot');
    await settle();
    expect(screen.getByText('Showing the first 20. Type more to narrow.')).toBeVisible();
  });

  it('keeps the count for fewer matches than the cap', async () => {
    mount(vi.fn().mockResolvedValue(deep));
    type('Omega');
    await settle();
    expect(screen.getByText('1 match')).toBeVisible();
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
  });
});
