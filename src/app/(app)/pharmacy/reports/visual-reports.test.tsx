import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
const read = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trpc', () => ({ trpc: { pharmacyReports: { visualChart: { useQuery: read } } } }));
import { VisualReports } from './visual-reports';

it('compares recorded sales against an empty prior period and opens the selected previous day', () => {
  read.mockImplementation(({ previous, bucket, chart }) => ({
    data: {
      period: previous
        ? { from: '2026-11-23', to: '2026-11-23' }
        : { from: '2026-11-24', to: '2026-11-24' },
      rows:
        previous || bucket
          ? []
          : [
              {
                key: '2026-11-24',
                label: '2026-11-24',
                value: chart === 'salesPayment' ? 800 : 1000,
                amount: chart === 'salesPayment' ? 800 : 1000,
                base: 0,
                excluded: 0,
              },
            ],
    },
  }));
  render(
    <VisualReports
      initialPeriod={{ from: '2026-11-24', to: '2026-11-24' }}
      initialReport="Sales"
      branches={[{ id: 'main', name: 'Main' }]}
      currency="PKR"
      today="2026-11-24"
    />
  );
  expect(screen.getByText('Up PKR 10.00')).toBeVisible();
  expect(screen.getByText('Payments received')).toBeVisible();
  const figure = screen.getByRole('figure', { name: 'Sales by day' });
  fireEvent.click(within(figure).getByText('Chart values and details'));
  fireEvent.click(within(figure).getByRole('button', { name: 'Previous period, 2026-11-23' }));
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ previous: true, bucket: '2026-11-23' }),
    expect.anything()
  );
  for (const [, options] of read.mock.calls) {
    expect(options).toMatchObject({ trpc: { context: { independentSection: true } } });
  }
});

it('reserves the chart area for each independently loading panel', () => {
  read.mockReturnValue({ data: undefined, isError: false });
  render(<VisualReports initialReport="Sales" branches={[]} currency="PKR" today="2026-11-24" />);
  for (const name of ['sales by day', 'sales by cashier']) {
    const pending = screen.getByText('Loading ' + name + '…');
    expect(pending).toHaveAttribute('aria-busy', 'true');
    expect(pending).toHaveClass('min-h-56');
  }
});

it('shows all ranked figures on request and explains a capped list', async () => {
  const { VisualReportTable } = await import('./visual-report-table');
  const rows = Array.from({ length: 12 }, (_, i) => ({
    key: String(i),
    label: 'Medicine ' + i,
    amount: 100 - i,
    base: 100,
    value: 100 - i,
    excluded: 0,
  }));
  render(
    <VisualReportTable
      title="Ranked medicines"
      scope="Synthetic"
      rows={rows}
      unit="percent"
      currency={null}
      select={() => {}}
      format={String}
      ranking="highest"
      rankingTruncated
    />
  );
  // Export from the collapsed and filtered view: the workbook still has every ranked medicine.
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Medicine 11' } });
  const { Workbook } = await import('exceljs');
  const capture = vi.fn<(blob: Blob) => string>().mockReturnValue('blob:synthetic-file');
  const original = URL.createObjectURL;
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  try {
    URL.createObjectURL = capture;
    fireEvent.click(screen.getByRole('button', { name: 'Export to Excel' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(capture.mock.calls[0]![0]);
    });
    const book = new Workbook();
    await book.xlsx.load(bytes);
    const sheet = book.worksheets[0]!;
    expect(sheet.getColumn(1).values.slice(4)).toEqual(rows.map((row) => row.label));
    expect(sheet.getCell('A2').value).toEqual(expect.stringContaining('5,000'));
  } finally {
    URL.createObjectURL = original;
    click.mockRestore();
  }
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
  expect(screen.queryByRole('button', { name: 'Medicine 11' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /show all/i }));
  expect(screen.getByRole('button', { name: 'Medicine 11' })).toBeVisible();
  expect(screen.getByRole('note')).toHaveTextContent('5,000');
});

it('explains the positive net revenue requirement on both medicine margin rankings', () => {
  read.mockReturnValue({ data: { period: { from: '2026-11-24', to: '2026-11-24' }, rows: [] } });
  render(<VisualReports initialReport="Profit" branches={[]} currency="PKR" today="2026-11-24" />);
  expect(screen.getAllByText(/only products with positive net revenue are ranked/i)).toHaveLength(
    2
  );
});

it('offers only admitted source reports and does not sum daily stock balances', () => {
  read.mockImplementation(({ chart, previous }) => ({
    data: {
      period: { from: '2026-11-23', to: '2026-11-24' },
      rows:
        chart === 'stockDay'
          ? [1000, previous ? 3000 : 4000].map((value, i) => ({
              key: '2026-11-' + (23 + i),
              label: 'Day ' + i,
              amount: value,
              value,
              base: 0,
              excluded: 0,
            }))
          : [],
    },
  }));
  render(
    <VisualReports
      initialReport="Sales"
      branches={[]}
      currency="PKR"
      today="2026-11-24"
      access={{ Stock: true }}
    />
  );
  expect(screen.queryByRole('button', { name: 'Purchasing' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Stock' }));
  expect(screen.getByText('Up PKR 10.00')).toBeVisible();
  expect(screen.queryByText('PKR 50.00')).not.toBeInTheDocument();
  expect(screen.getByText(/Available stock.*Current position/)).toBeVisible();
});
it('labels the source and date range for imported sales and leaves missing days unavailable', () => {
  read.mockReturnValue({
    data: {
      period: { from: '2026-11-24', to: '2026-11-25' },
      coverage: { from: '2025-01-01', to: '2026-11-24' },
      rows: [
        { key: '2026-11-24', label: '2026-11-24', amount: 800, value: 800, base: 40, excluded: 0 },
      ],
    },
  });
  render(
    <VisualReports
      initialReport="Imported history"
      branches={[]}
      currency="PKR"
      today="2026-11-24"
      access={{ 'Imported history': true }}
    />
  );
  expect(
    screen.getAllByText(/Imported from Abuzar · 2025-01-01 to 2026-11-24/).length
  ).toBeGreaterThan(1);
  const figure = screen.getByRole('figure', { name: 'Imported sales and refunds by day' });
  fireEvent.click(within(figure).getByText('Chart values and details'));
  expect(within(figure).getAllByText('Unavailable').length).toBeGreaterThan(0);
});
