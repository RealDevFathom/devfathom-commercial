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

function openPicker() {
  const selector = (
    <MedicinePackField
      name="medicineId-0"
      label="Line 1 — medicine and pack"
      notice={null}
      initialCount={24}
      options={[{ value: 'one|box|10', label: 'Medicine one — BOX' }]}
      hasMoreMedicines
    />
  );
  render(
    <form aria-label="Requisition">
      <ProgressiveLines
        lines={[{ selector, fields: <input aria-label="Packs" name="quantityPacks-0" /> }]}
      />
    </form>
  );
  const form = screen.getByRole('form') as HTMLFormElement;
  return {
    pack: screen.getByRole('combobox'),
    search: screen.getByRole('searchbox'),
    values: () => Object.fromEntries(new FormData(form)),
  };
}

function result(id: string) {
  return {
    medicines: [
      {
        id,
        productName: id,
        packs: [
          {
            packLevelId: 'strip',
            level: 'STRIP',
            canonicalUnitsPerPack: 8,
            conversionLabel: '8 units',
          },
        ],
      },
    ],
    hasMore: false,
  };
}
async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(260);
  });
}

describe('paged purchase pack options', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    query.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('browses the full catalogue without dropping the chosen pack or the typed quantity', async () => {
    query.mockResolvedValueOnce(result('twenty-five'));
    const { pack, values } = openPicker();
    expect(query).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Next medicines' }));
    await tick();
    expect(query).toHaveBeenCalledWith({ term: '', offset: 24 });
    fireEvent.change(pack, { target: { value: 'twenty-five|strip|8' } });
    fireEvent.change(screen.getByLabelText('Packs'), { target: { value: '6' } });
    fireEvent.click(screen.getByRole('button', { name: 'Previous medicines' }));
    expect(values()).toEqual({ 'medicineId-0': 'twenty-five|strip|8', 'quantityPacks-0': '6' });
    expect(query).toHaveBeenCalledTimes(1);
    fireEvent.change(pack, { target: { value: '' } });
    expect(screen.getByLabelText('Packs')).not.toBeVisible();
  });

  it('ignores older searches and keeps the selected record through an error and retry', async () => {
    let release!: (value: ReturnType<typeof result>) => void;
    query
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      )
      .mockResolvedValueOnce(result('latest'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ medicines: [], hasMore: false });
    const { pack, search, values } = openPicker();
    fireEvent.change(search, { target: { value: 'old' } });
    await tick();
    fireEvent.change(search, { target: { value: ' latest ' } });
    expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false);
    await tick();
    expect(query).toHaveBeenLastCalledWith({ term: 'latest', offset: 0 });
    await act(async () => {
      release(result('old'));
    });
    expect(screen.queryByRole('option', { name: /old/ })).toBeNull();
    fireEvent.change(pack, { target: { value: 'latest|strip|8' } });
    fireEvent.change(search, { target: { value: 'unknown' } });
    await tick();
    expect(values()['medicineId-0']).toBe('latest|strip|8');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await tick();
    expect(screen.getByRole('status')).toHaveTextContent('No matching medicines.');
    expect(values()['medicineId-0']).toBe('latest|strip|8');
  });
});
