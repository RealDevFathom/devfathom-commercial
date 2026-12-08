import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PriceNoticesView } from './price-notices';

vi.mock('@/lib/trpc', () => ({ trpc: {} }));

const asOf = new Date('2026-12-01T00:00:00Z');
const box = {
  id: 'box',
  medicineId: 'medicine',
  medicine: 'Example Tablet',
  aliases: ['Sample Alias'],
  presentation: 'Tablet 10 mg',
  packLevel: 'BOX',
  units: 100,
  effectiveDate: asOf,
  source: 'manual',
  confirmedMrpMinor: 10000,
  sellingPriceMinor: null,
  amountMinor: null,
  percent: null,
  mrpUnitMinor: 100,
  sellingUnitMinor: null,
  packConversion: { label: '1 box = 10 strips = 100 tablets', item: 'tablet' },
};
function show(
  packRows: (Omit<typeof box, 'units' | 'mrpUnitMinor' | 'packConversion'> & {
    units: number | null;
    mrpUnitMinor: number | null;
    packConversion?: typeof box.packConversion;
  })[]
) {
  render(<PriceNoticesView data={{ asOf, rows: [], packRows }} onRetry={vi.fn()} />);
}

describe('price notices access and heading style', () => {
  it('tells a refused cashier who to ask and links back to the Counter', () => {
    render(<PriceNoticesView forbidden onRetry={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'You cannot open price notices' })).toBeVisible();
    expect(screen.getByText('You cannot open price notices. Ask the owner.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to the Counter' })).toHaveAttribute(
      'href',
      '/pharmacy/counter'
    );
  });
  it('uses the muted table heading style', () => {
    show([box]);
    for (const head of document.querySelectorAll('thead'))
      expect(head.className).toContain('text-text-muted');
  });
});

describe('Q7 current medicine prices', () => {
  it('shows the box-to-tablet breakdown and a readable per-tablet MRP', () => {
    show([box]);
    expect(screen.getByText('1 box = 10 strips = 100 tablets')).toBeVisible();
    expect(screen.getByText(/1\.00 per tablet/)).toBeVisible();
    expect(screen.queryByText(/\/ UNIT/)).not.toBeInTheDocument();
  });

  it('explains when no pack size is available without inventing a per-item price', () => {
    show([{ ...box, units: null, mrpUnitMinor: null, packConversion: undefined }]);
    expect(screen.getByText('Pack size not set')).toBeVisible();
    expect(screen.queryByText(/per tablet|\/ UNIT/)).not.toBeInTheDocument();
  });

  it('limits each page to 50 packs and searches aliases across the full list', () => {
    show([
      ...Array.from({ length: 51 }, (_, index) => ({
        ...box,
        id: `test-${index}`,
        medicine: `Example ${index + 1}`,
        aliases: [],
      })),
      box,
    ]);
    const table = within(screen.getByRole('table', { name: 'Current pack variance, PKR' }));
    expect(table.getAllByRole('row')).toHaveLength(51);
    expect(table.queryByText('Example Tablet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(table.getAllByRole('row')).toHaveLength(3);
    expect(table.getByText('Example Tablet')).toBeVisible();
    const search = screen.getByRole('searchbox', { name: 'Search medicines' });
    fireEvent.change(search, { target: { value: '  SAMPLE ALIAS ' } });
    expect(table.getAllByRole('row')).toHaveLength(2);
    expect(screen.getByText('Showing 1–1 of 1 pack')).toBeVisible();
    fireEvent.change(search, { target: { value: 'nothing matches' } });
    expect(screen.getByText('No medicines match your search.')).toBeVisible();
  });
});
