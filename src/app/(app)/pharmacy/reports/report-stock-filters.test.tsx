import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { selectFieldControl } from '@/lib/testing/select-field';
import { ReportStockFilters } from './report-stock-filters';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trpc', () => ({
  trpc: { pharmacyReports: { filterOptions: { useQuery: lookup } } },
}));

const branches = [
  { id: 'main', name: 'Main' },
  { id: 'west', name: 'West' },
];
const ingredient = { id: 'ingredient-1', label: 'Paracetamol' };
const batch = { id: 'batch-1', label: 'Tablet · Batch B1 · Expiry not recorded' };
const field = (name: string) => screen.getByRole('combobox', { name });
const control = (name: string) => selectFieldControl(field(name));
function renderFilters(initial = {}) {
  render(
    <form aria-label="Filters">
      <ReportStockFilters branches={branches} {...initial}>
        {null}
      </ReportStockFilters>
    </form>
  );
  return () => Object.fromEntries(new FormData(screen.getByRole<HTMLFormElement>('form')));
}

describe('Report stock filters', () => {
  beforeEach(() => {
    lookup.mockReset().mockImplementation(({ dimension }) => ({
      data: {
        options: [dimension === 'ingredient' ? ingredient : batch],
        more: false,
        hasMatches: true,
      },
    }));
  });

  it('submits explicit All until a name is chosen and keeps search text out of the GET', async () => {
    const values = renderFilters();
    expect(values()).toEqual({ branch: '', ingredient: '', batch: '' });
    expect(field('Ingredient')).toHaveTextContent('All ingredients');
    expect(field('Batch')).toHaveTextContent('All batches');
    const search = screen.getByRole('searchbox', { name: 'Search ingredients' });
    fireEvent.change(search, { target: { value: 'pa' } });
    fireEvent.change(search, { target: { value: '  para  ' } });
    await waitFor(() =>
      expect(lookup).toHaveBeenCalledWith(
        expect.objectContaining({ dimension: 'ingredient', search: 'para' }),
        expect.anything()
      )
    );
    expect(lookup).not.toHaveBeenCalledWith(
      expect.objectContaining({ search: 'pa' }),
      expect.anything()
    );
    fireEvent.change(control('Ingredient'), { target: { value: ingredient.id } });
    fireEvent.change(control('Batch'), { target: { value: batch.id } });
    expect(values()).toEqual({ branch: '', ingredient: ingredient.id, batch: batch.id });
    fireEvent.change(control('Batch'), { target: { value: '' } });
    expect(values().batch).toBe('');
  });

  it('narrows a lookup to the newly selected branch, keeping an unavailable selection private', () => {
    lookup.mockImplementation(({ branchId }) => ({
      data: {
        options: branchId === 'west' ? [] : [batch],
        more: false,
        hasMatches: branchId !== 'west',
      },
    }));
    const values = renderFilters({ branch: 'main', batch: batch.id });
    expect(field('Batch')).toHaveTextContent(batch.label);
    fireEvent.change(control('Branch'), { target: { value: 'west' } });
    expect(lookup).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: 'west', dimension: 'batch', selectedId: batch.id }),
      expect.anything()
    );
    expect(values().batch).toBe(batch.id);
    expect(field('Batch')).toHaveTextContent('Selected batch unavailable');
    expect(field('Batch')).toHaveAccessibleDescription('No matching batches.');
    expect(screen.queryByText(batch.label)).toBeNull();
    expect(screen.queryByText(batch.id)).toBeNull();
  });

  it('keeps the selected batch while searching and allows clearing after failure', async () => {
    lookup.mockImplementation(({ search }) =>
      search
        ? { isError: true, error: new Error('private lookup detail') }
        : { data: { options: [batch], more: true, hasMatches: true } }
    );
    const values = renderFilters({ batch: batch.id });
    expect(field('Batch')).toHaveAccessibleDescription(/Type more to narrow/);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search batches' }), {
      target: { value: 'unknown' },
    });
    expect(field('Batch')).toHaveAccessibleDescription('Searching…');
    expect(values().batch).toBe(batch.id);
    await waitFor(() => expect(field('Batch')).toHaveAccessibleDescription(/Names could not load/));
    expect(values().batch).toBe(batch.id);
    expect(screen.queryByText('private lookup detail')).toBeNull();
    expect(
      within(control('Batch')).getByRole('option', { name: 'All batches', hidden: true })
    ).toHaveValue('');
    fireEvent.change(control('Batch'), { target: { value: '' } });
    expect(values().batch).toBe('');
  });

  it('uses Enter to finish a search without submitting the report or losing the chosen batch', () => {
    lookup.mockImplementation(({ dimension, search }) => ({
      data: {
        options: [dimension === 'ingredient' ? ingredient : batch],
        more: false,
        hasMatches: !search,
      },
    }));
    const values = renderFilters({ batch: batch.id });
    const search = screen.getByRole('searchbox', { name: 'Search batches' });
    fireEvent.change(search, { target: { value: 'different' } });
    expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false);
    expect(field('Batch')).toHaveAccessibleDescription('No matching batches.');
    expect(field('Batch')).toHaveTextContent(batch.label);
    expect(values().batch).toBe(batch.id);
  });

  it('does not request suggestions without report branches', () => {
    renderFilters({ branches: [] });
    for (const [, options] of lookup.mock.calls) expect(options.enabled).toBe(false);
    expect(screen.getByRole('searchbox', { name: 'Search batches' })).toBeDisabled();
  });
});
