import { selectFieldControl } from '@/lib/testing/select-field';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

it('hides cached sales and payment comparisons after a failed refetch and allows retry', () => {
  const retrySales = vi.fn();
  read.mockImplementation(({ chart, previous }) => {
    const key = previous ? '2026-11-23' : '2026-11-24';
    const amount = previous ? 500 : 1000;
    return {
      isError: previous,
      refetch: previous && chart === 'salesDay' ? retrySales : vi.fn(),
      data: {
        period: { from: key, to: key },
        rows: [{ key, label: key, amount, value: amount, base: 0, excluded: 0 }],
      },
    };
  });
  render(
    <VisualReports
      initialPeriod={{ from: '2026-11-24', to: '2026-11-24' }}
      initialReport="Sales"
      branches={[]}
      currency="PKR"
      today="2026-11-24"
    />
  );
  expect(screen.getAllByText('Comparison unavailable')).toHaveLength(2);
  const figure = screen.getByRole('figure', { name: 'Sales by day' });
  fireEvent.click(within(figure).getByText('Chart values and details'));
  expect(within(figure).queryByText('Previous period')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry comparison' }));
  expect(retrySales).toHaveBeenCalledOnce();
});

it.each(['salesDay', 'salesPayment'])(
  'hides retained %s data and retries a failed current refresh',
  async (failed) => {
    const day = '2026-11-24';
    const period = { from: day, to: day };
    const sales = failed === 'salesDay';
    const staleAmount = sales ? 'PKR 10.00' : 'PKR 7.00';
    const staleDelta = sales ? 'Up PKR 8.00' : 'Up PKR 5.00';
    const title = sales ? 'Sales by day' : 'Sales by payment method';
    const retry = Promise.withResolvers<void>();
    let recovering = false;
    type Input = { chart: string; previous: boolean };
    const request = vi.fn(async ({ chart, previous }: Input) => {
      const date = previous ? '2026-11-23' : day;
      const payment = chart === 'salesPayment';
      const key = payment ? 'Card' : date;
      let amount = payment ? 700 : 1000;
      if (previous) amount = 200;
      else if (recovering && chart === failed) {
        await retry.promise;
        amount = 1400;
      }
      const row = { key, label: key, amount, value: amount, base: 0, excluded: 0 };
      return {
        period: { from: date, to: date },
        rows: payment || chart === 'salesDay' ? [row] : [],
      };
    });
    read.mockImplementation(function useVisualChart(
      input: Input,
      options: { enabled?: boolean; retry: boolean }
    ) {
      return useQuery({ ...options, queryKey: [input], queryFn: () => request(input) });
    });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <VisualReports
          initialReport="Sales"
          initialPeriod={period}
          branches={[]}
          currency="PKR"
          today={day}
        />
      </QueryClientProvider>
    );
    try {
      await screen.findByText('Up PKR 8.00');
      await screen.findByText('Up PKR 5.00');
      if (!sales) choose('Figures to show', failed);
      expect(screen.getByRole('figure', { name: title })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Export to Excel' })).toBeEnabled();
      const input = { chart: failed, preset: 'custom', custom: period, previous: false };
      request.mockClear();
      request.mockRejectedValueOnce(new Error('Interrupted refresh'));
      await act(async () => {
        await client.refetchQueries({ queryKey: [input], exact: true });
      });
      expect(client.getQueryData([input])).toMatchObject({
        rows: [{ amount: sales ? 1000 : 700 }],
      });
      await waitFor(() => expect(screen.queryByText(staleDelta)?.textContent ?? null).toBeNull());
      expect(screen.queryAllByText(staleAmount)).toHaveLength(0);
      expect(screen.queryByRole('figure', { name: title })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Export to Excel' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Print / Save as PDF' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Retry figures' })).toBeEnabled();
      expect(screen.getByText(sales ? 'Up PKR 5.00' : 'Up PKR 8.00')).toBeVisible();

      recovering = true;
      const name = sales ? 'Retry report' : 'Retry payments';
      fireEvent.click(screen.getByRole('button', { name }));
      await screen.findByText('Loading figures…');
      expect(screen.queryAllByText(staleAmount)).toHaveLength(0);
      expect(screen.queryByRole('button', { name: 'Export to Excel' })).toBeNull();
      await act(async () => {
        retry.resolve();
      });
      await screen.findByText('Up PKR 12.00');
      const figures = screen.getByRole('region', { name: title + ' · figures' });
      expect(within(figures).getByText('PKR 14.00')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Export to Excel' })).toBeEnabled();
      expect(request.mock.calls).toEqual([[input], [input]]);
    } finally {
      unmount();
      client.clear();
      read.mockReset();
    }
  }
);

const comparisonReports = {
  Collected: ['Customers and credit', 'creditDay'],
  'Completed sales': ['Purchasing', 'purchaseDay'],
  'Net purchases': ['Purchasing', 'purchaseDay'],
  Refunds: ['Imported history', 'importedDay'],
} as const;

it.each<[keyof typeof comparisonReports, string, string, string]>([
  ['Collected', 'empty current', 'PKR 0.00', 'Down PKR 8.00'],
  ['Collected', 'empty previous', 'PKR 8.00', 'Up PKR 8.00'],
  ['Completed sales', 'empty current', 'PKR 0.00', 'Down PKR 8.00'],
  ['Completed sales', 'empty previous', 'PKR 8.00', 'Up PKR 8.00'],
  ['Collected', 'cached previous error', 'PKR 8.00', 'Comparison unavailable'],
  ['Collected', 'missing previous', 'PKR 8.00', 'Comparison unavailable'],
  ['Completed sales', 'PKR current and USD previous', 'PKR 8.00', 'Comparison unavailable'],
  ['Net purchases', 'empty current and USD previous', 'PKR 0.00', 'Comparison unavailable'],
  ['Refunds', 'empty current', '—', 'Comparison unavailable'],
  ['Refunds', 'empty previous', 'PKR 8.00', 'Comparison unavailable'],
])('compares %s with %s data', (label, scenario, value, delta) => {
  const [report, mainChart] = comparisonReports[label];
  read.mockImplementation(({ chart, previous }) => {
    if (previous && scenario === 'missing previous') return { data: undefined, isError: true };
    const key = previous ? '2026-11-23' : '2026-11-24';
    const empty = scenario.startsWith(previous ? 'empty previous' : 'empty current');
    const currency = previous && scenario.endsWith('USD previous') ? 'USD' : 'PKR';
    const rows =
      chart !== mainChart || empty
        ? []
        : [{ key, label: key, amount: 1000, value: 1000, base: 800, excluded: 0 }];
    return {
      isError: previous && scenario === 'cached previous error',
      data: {
        period: { from: key, to: key },
        postedCurrencies: chart === 'purchaseDay' && rows.length ? [currency] : [],
        rows,
      },
    };
  });
  render(
    <VisualReports
      initialReport={report}
      initialPeriod={{ from: '2026-11-24', to: '2026-11-24' }}
      branches={[]}
      currency="PKR"
      today="2026-11-24"
    />
  );
  const heading = screen.getByText(label, { selector: '[data-slot="stat"] > div' });
  const stat = within(heading.parentElement!);
  expect(stat.getByText(value, { selector: 'div' })).toBeVisible();
  expect(stat.getByText(delta)).toBeVisible();
});

function purchasingReport(currency = 'PKR') {
  const date = '2026-11-24';
  const period = { from: date, to: date };
  const periodAnchor = date + 'T12:00:00.000Z';
  const chart = (key: string, amount: number, base = 0) => ({
    period,
    periodAnchor,
    supplierCreditCurrency: 'PKR',
    postedCurrencies: key === 'Claim' ? [] : [currency],
    rows: [{ key, label: key, amount, value: amount, base, excluded: 0 }],
  });
  return {
    ...chart(date, -125, 800),
    purchasingComparison: {
      currency,
      period,
      periodAnchor,
      branchId: 'main',
      netPurchasesMinor: -125,
      completedSalesMinor: 800,
      expectedReturnCreditMinor: currency === 'PKR' ? 50 : null,
      purchasesComparedWithSales: 'below',
    },
    purchasingCharts: {
      purchaseSupplier: chart('Supplier', -125),
      supplierReturn: chart('Claim', 50),
    },
  };
}

function purchasingView(currency = 'PKR', admitted = true) {
  return (
    <VisualReports
      initialReport="Purchasing"
      access={{ Purchasing: admitted }}
      initialBranch="main"
      branches={[
        { id: 'main', name: 'Main' },
        { id: 'west', name: 'West' },
      ]}
      today="2026-11-24"
      currency={currency}
    />
  );
}

it('uses one current purchasing read for the comparison, supplier charts, figures and Excel', async () => {
  const data = purchasingReport();
  const request = vi.fn(async (input: { previous?: boolean; bucket?: string }) => {
    if (input.bucket) return { ...data.purchasingCharts.supplierReturn, rows: [] };
    if (input.previous) return { period: { from: '2026-10-31', to: '2026-10-31' }, rows: [] };
    return data;
  });
  read.mockImplementation(function useVisualChart(input, options) {
    return useQuery({ ...options, queryKey: [input], queryFn: () => request(input) });
  });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 0 } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>{purchasingView()}</QueryClientProvider>
  );
  try {
    const note = await screen.findByText(/^Net purchases were below completed sales/);
    expect(note).toHaveTextContent('separate from purchases and cash payments');
    expect(screen.getByText('Expected return credit').parentElement).toHaveTextContent('PKR 0.50');
    expect(screen.getByText('Net purchases').parentElement).toHaveTextContent('PKR -1.25');
    expect(
      screen.getByText('Completed sales', { selector: '.eyebrow' }).parentElement
    ).toHaveTextContent('PKR 8.00');
    fireEvent.click(screen.getByRole('switch', { name: 'Compare with previous period' }));
    expect(note).toBeVisible();
    choose('Figures to show', 'purchaseSupplier');
    expect(
      within(screen.getByRole('region', { name: 'Purchases by supplier · figures' })).getByRole(
        'button',
        { name: 'Supplier' }
      )
    ).toBeVisible();
    choose('Figures to show', 'supplierReturn');
    const sheet = await exportFigures();
    expect(sheet.getCell('A2').value).toEqual(
      expect.stringContaining(
        'Main · 2026-11-24 · Whole period · Net purchases PKR -1.25 · Completed sales PKR 8.00 · Expected return credit PKR 0.50'
      )
    );
    expect(sheet.getCell('A4').value).toBe('Claim');
    expect(sheet.getCell('B4').value).toBe(0.5);
    expect(request.mock.calls.filter(([input]) => !input.previous)).toHaveLength(1);
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Returns to suppliers · figures' })).getByRole(
        'button',
        { name: 'Claim' }
      )
    );
    await screen.findByText('No matching records for this group.');
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        chart: 'supplierReturn',
        bucket: 'Claim',
        branchId: 'main',
        periodAnchor: data.periodAnchor,
      })
    );
  } finally {
    unmount();
    client.clear();
  }
});

it('preserves missing purchase totals and confirmed zero credit, then hides a failed refresh', () => {
  const data = purchasingReport();
  const partial = {
    ...data,
    purchasingComparison: {
      ...data.purchasingComparison,
      netPurchasesMinor: null,
      purchasesComparedWithSales: null,
      expectedReturnCreditMinor: 0,
    },
  };
  read.mockReturnValue({ data: partial });
  const view = render(purchasingView());
  expect(screen.getByText('Net purchases').parentElement).toHaveTextContent('—');
  expect(screen.getByText('Expected return credit').parentElement).toHaveTextContent('PKR 0.00');
  expect(screen.getByText(/^Purchases and sales could not be compared/)).toBeVisible();
  expect(screen.getByText(/Whole period · Net purchases Unavailable/)).toBeVisible();
  choose('Figures to show', 'purchaseSupplier');
  read.mockReturnValue({ data: partial, isError: true });
  view.rerender(purchasingView());
  expect(screen.queryByText(/Whole period/)).toBeNull();
  expect(screen.queryByText('Expected return credit')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Export to Excel' })).toBeNull();
});

it('isolates a replaced sole branch even when its purchasing comparison is unavailable', async () => {
  const data = { ...purchasingReport(), purchasingComparison: null };
  const request = vi.fn(
    async ({
      branchId,
      previous,
      bucket,
    }: {
      branchId: string;
      previous?: boolean;
      bucket?: string;
    }) => {
      if (previous || bucket) return { ...data, rows: [] };
      const row = {
        ...data.purchasingCharts.purchaseSupplier.rows[0]!,
        label: branchId + ' supplier',
      };
      return {
        ...data,
        purchasingCharts: {
          ...data.purchasingCharts,
          purchaseSupplier: { ...data.purchasingCharts.purchaseSupplier, rows: [row] },
        },
      };
    }
  );
  read.mockImplementation(function useVisualChart(input, options) {
    return useQuery({ ...options, queryKey: [input], queryFn: () => request(input) });
  });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const view = (id: string) => (
    <QueryClientProvider client={client}>
      <VisualReports
        initialReport="Purchasing"
        access={{ Purchasing: true }}
        branches={[{ id, name: id }]}
        currency="PKR"
        today="2026-11-24"
      />
    </QueryClientProvider>
  );
  const { rerender, unmount } = render(view('Main'));
  try {
    await screen.findByText(/^Main · 2026-11-24 · Whole period/);
    choose('Figures to show', 'purchaseSupplier');
    const figures = () =>
      within(screen.getByRole('region', { name: 'Purchases by supplier · figures' }));
    fireEvent.click(figures().getByRole('button', { name: 'Main supplier' }));
    await screen.findByText('No matching records for this group.');
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: 'Main', bucket: 'Supplier' })
    );
    rerender(view('West'));
    expect(screen.queryByText(/Main supplier/)).toBeNull();
    await screen.findByText(/^West · 2026-11-24 · Whole period/);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: 'West', previous: true })
    );
    expect(screen.queryByRole('button', { name: 'Close details' })).toBeNull();
    const sheet = await exportFigures();
    expect(sheet.getCell('A4').value).toBe('West supplier');
  } finally {
    unmount();
    client.clear();
  }
});

it.each(['refusal', 'new anchor'])(
  'hides open supplier records after a main report refresh with %s',
  (reason) => {
    const data = purchasingReport();
    const details = {
      ...data.purchasingCharts.purchaseSupplier,
      rows: [{ key: 'invoice', label: 'Receipt details', amount: -125, excluded: 0 }],
    };
    read.mockImplementation(({ bucket }) => ({ data: bucket ? details : data }));
    const view = render(purchasingView());
    choose('Figures to show', 'purchaseSupplier');
    const figures = within(screen.getByRole('region', { name: 'Purchases by supplier · figures' }));
    fireEvent.click(figures.getByRole('button', { name: 'Supplier' }));
    expect(screen.getByText('Receipt details')).toBeVisible();
    const refreshed =
      reason === 'refusal'
        ? { isError: true, data }
        : { data: { ...data, periodAnchor: '2026-11-25T12:00:00.000Z' } };
    read.mockClear();
    read.mockImplementation(({ bucket }) => (bucket ? { data: details } : refreshed));
    view.rerender(purchasingView());
    expect(screen.queryByText('Receipt details')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close details' })).toBeNull();
    expect(read.mock.calls.some(([input]) => input.bucket)).toBe(false);
  }
);

it('hides cached purchasing figures when the branch scope or report access changes', () => {
  const data = purchasingReport();
  read.mockReturnValue({ data });
  const view = render(purchasingView());
  choose('Branch', 'west');
  expect(screen.getByText(/The purchasing scope changed/)).toBeVisible();
  expect(screen.queryByText(/Whole period/)).toBeNull();
  choose('Branch', 'main');
  expect(screen.getByText('Expected return credit')).toBeVisible();
  view.rerender(purchasingView('PKR', false));
  expect(screen.getByText(/Purchasing is no longer available/)).toBeVisible();
  expect(screen.queryByText('Expected return credit')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Export to Excel' })).toBeNull();
  expect(read).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ enabled: false })
  );
});

it('keeps expected supplier credit in its own currency across figures and records', async () => {
  const data = purchasingReport('USD');
  read.mockImplementation(({ bucket }) => ({
    data: bucket ? data.purchasingCharts.supplierReturn : data,
  }));
  await act(async () => {
    render(purchasingView('USD'));
  });
  expect(screen.getByText('Expected return credit').parentElement).toHaveTextContent('Unavailable');
  choose('Figures to show', 'supplierReturn');
  const sheet = await exportFigures();
  expect(sheet.getCell('B4').numFmt).toContain('PKR');
  fireEvent.click(
    within(screen.getByRole('region', { name: 'Returns to suppliers · figures' })).getByRole(
      'button',
      { name: 'Claim' }
    )
  );
  expect(screen.getByRole('listitem')).toHaveTextContent('PKR 0.50');
  expect(screen.queryByText('USD 0.50')).toBeNull();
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

function rankedRows() {
  return Array.from({ length: 12 }, (_, i) => ({
    key: String(i),
    label: 'Medicine ' + i,
    amount: 100 - i,
    base: 100,
    value: 100 - i,
    excluded: 0,
  }));
}

async function renderRankedFigures(
  rankingTruncated = false,
  ranking: 'highest' | 'lowest' = 'highest',
  rows = rankedRows()
) {
  const { VisualReportTable } = await import('./visual-report-table');
  render(
    <VisualReportTable
      title="Ranked medicines"
      scope="Synthetic"
      rows={rows}
      unit="percent"
      currency={null}
      select={() => {}}
      format={String}
      ranking={ranking}
      rankingTruncated={rankingTruncated}
    />
  );
  return rows;
}

async function exportFigures() {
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
    return book.worksheets[0]!;
  } finally {
    URL.createObjectURL = original;
    click.mockRestore();
  }
}

it('shows all ranked figures on request and explains a capped list', async () => {
  const rows = await renderRankedFigures(true);
  const figures = screen.getByRole('region', { name: 'Ranked medicines · figures' });
  expect(figures).toHaveAttribute('tabindex', '0');
  expect(within(figures).getByRole('table')).toBeVisible();
  figures.focus();
  expect(figures).toHaveFocus();

  // Export from the collapsed and filtered view: the workbook still has every ranked medicine.
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Medicine 11' } });
  const sheet = await exportFigures();
  expect(sheet.getColumn(1).values.slice(4)).toEqual(rows.map((row) => row.label));
  expect(sheet.getCell('A2').value).toEqual(expect.stringContaining('5,000'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
  expect(screen.queryByRole('button', { name: 'Medicine 11' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /show all/i }));
  expect(screen.getByRole('button', { name: 'Medicine 11' })).toBeVisible();
  expect(screen.getByRole('note')).toHaveTextContent('5,000');
});

function expectRankingNotice(notice?: HTMLElement) {
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  const excel = screen.getByRole('button', { name: 'Export to Excel' });
  for (const control of [search, excel]) {
    if (notice) {
      expect(control).toHaveAccessibleDescription(notice.textContent!);
      expect(control).toHaveAttribute('aria-describedby', notice.id);
    } else {
      expect(control).not.toHaveAccessibleDescription();
      expect(control).not.toHaveAttribute('aria-describedby');
    }
  }
}

it('shares one capped ranking notice between search and Excel even during search', async () => {
  await renderRankedFigures(true);
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  const checkNotice = () => {
    const notice = screen.getByRole('note');
    expect(notice).toBeVisible();
    expect(screen.queryByText(/full ranked list/i)).toBeNull();
    expect(notice).toHaveTextContent('The table covers only the first 5,000 ranked rows.');
    expect(notice).toHaveTextContent('Excel includes all of those rows even when you search.');
    expectRankingNotice(notice);
  };

  checkNotice();
  fireEvent.change(search, { target: { value: 'Medicine 11' } });
  expect(screen.getByRole('button', { name: 'Medicine 11' })).toBeVisible();
  checkNotice();
  fireEvent.change(search, { target: { value: '' } });
  checkNotice();
});

it('describes search and Excel with the short ranking notice only while filtered', async () => {
  await renderRankedFigures(false, 'highest', rankedRows().slice(0, 2));
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  const message = 'Excel includes the full ranked list.';

  expectRankingNotice();
  fireEvent.change(search, { target: { value: 'Medicine 1' } });
  const notice = screen.getByText(message);
  expect(notice).toBeVisible();
  expectRankingNotice(notice);
  fireEvent.change(search, { target: { value: '' } });
  expect(screen.queryByText(message)).toBeNull();
  expectRankingNotice();
});

function expectPrintScope(text?: string) {
  const notes = document.querySelectorAll('p[class~="print:block"]');
  expect(Array.from(notes, (note) => note.textContent)).toEqual(text ? [text] : []);
  if (text) {
    expect(notes[0]).toHaveClass('hidden');
    expect(notes[0]!.closest('[class~="print:hidden"]')).toBeNull();
  }
}

it('print scope restores the collapsed or expanded ranking after search', async () => {
  const rows = await renderRankedFigures();
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  const collapsed = 'Showing 10 of 12 ranked rows.';
  expectPrintScope(collapsed);
  fireEvent.change(search, { target: { value: 'MEDICINE 1' } });
  expectPrintScope('Filtered results · Showing 3 of 12 ranked rows.');
  expect(screen.getAllByRole('button', { name: /^Medicine / })).toHaveLength(3);
  expect(search.closest('[class~="print:hidden"]')).not.toBeNull();
  expect(document.body.textContent).not.toContain('MEDICINE 1');
  const sheet = await exportFigures();
  expect(sheet.getCell('A2').value).toBe('Synthetic');
  expect(sheet.getColumn(1).values.slice(4)).toEqual(rows.map((row) => row.label));

  fireEvent.change(search, { target: { value: '' } });
  expectPrintScope(collapsed);
  fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
  expectPrintScope();
  fireEvent.change(search, { target: { value: 'Medicine' } });
  expectPrintScope('Filtered results · Showing 12 of 12 ranked rows.');
  fireEvent.change(search, { target: { value: '' } });
  expectPrintScope();
  expect(screen.getByRole('button', { name: 'Medicine 11' })).toBeVisible();
});

it.each<['highest' | 'lowest', string]>([
  ['highest', 'lowest first'],
  ['lowest', 'highest first'],
])('print scope explains a reversed %s ranking and resets', async (ranking, order) => {
  const rows = rankedRows();
  if (ranking === 'lowest') rows.reverse();
  await renderRankedFigures(false, ranking, rows);
  const value = screen.getByRole('button', { name: /^Value/ });
  fireEvent.click(value);
  expectPrintScope(`Showing the first 10 of 12 ranked rows by value, ${order}.`);
  expect(screen.getAllByRole('button', { name: /^Medicine / })[0]).toHaveTextContent(
    rows.at(-1)!.label
  );
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'MEDICINE 1' } });
  expectPrintScope(`Filtered results · Showing 3 of 12 ranked rows by value, ${order}.`);
  fireEvent.change(search, { target: { value: '' } });
  fireEvent.click(value);
  expectPrintScope('Showing 10 of 12 ranked rows.');
});

it('print scope follows both group sort directions in a collapsed ranking', async () => {
  await renderRankedFigures();
  const group = screen.getByRole('button', { name: /^Group/ });
  fireEvent.click(group);
  expectPrintScope('Showing the first 10 of 12 ranked rows by group, A to Z.');
  fireEvent.click(group);
  expectPrintScope('Showing the first 10 of 12 ranked rows by group, Z to A.');
  fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
  expectPrintScope();
  fireEvent.click(screen.getByRole('button', { name: 'Show first 10' }));
  expectPrintScope('Showing the first 10 of 12 ranked rows by group, Z to A.');
  fireEvent.click(screen.getByRole('button', { name: /^Value/ }));
  expectPrintScope('Showing 10 of 12 ranked rows.');
});

it('print scope counts only available ranked rows and keeps the cap separate', async () => {
  const row = rankedRows()[0]!;
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    ...row,
    key: String(i),
    label: 'Sample ' + String(i + 1).padStart(4, '0'),
  }));
  await renderRankedFigures(true, 'highest', rows);
  expectPrintScope('Showing 10 of 5,000 ranked rows.');
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  fireEvent.change(search, { target: { value: 'Sample 5000' } });
  expectPrintScope('Filtered results · Showing 1 of 5,000 ranked rows.');
  expect(screen.getByRole('button', { name: 'Sample 5000' })).toBeVisible();
  const cap = screen.getByRole('note');
  expect(cap).toHaveTextContent('The table covers only the first 5,000 ranked rows.');
  expect(cap.closest('[class~="print:hidden"]')).toBeNull();
  expectRankingNotice(cap);
});

it('print scope handles one unranked row and no matches without quoting the search', async () => {
  const { VisualReportTable } = await import('./visual-report-table');
  render(
    <VisualReportTable
      title="Category margin"
      scope="Synthetic"
      periodExcludedLines={1}
      rows={rankedRows().slice(0, 1)}
      unit="percent"
      currency={null}
      select={() => {}}
      format={String}
    />
  );
  expectPrintScope();
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  fireEvent.change(search, { target: { value: 'Medicine' } });
  expectPrintScope('Filtered results · Showing 1 of 1 row.');
  fireEvent.change(search, { target: { value: 'Private lookup' } });
  expectPrintScope('Filtered results · Showing 0 of 1 row.');
  expect(document.body.textContent).not.toContain('Private lookup');
  expect(screen.getByRole('button', { name: 'Print / Save as PDF' })).toBeDisabled();
  expect(screen.getByText(/1 line excluded across the whole period/)).toBeVisible();
  fireEvent.change(search, { target: { value: '' } });
  expectPrintScope();
});

it('labels a filtered unranked Excel subset and restores the full period after clearing', async () => {
  const period = { from: '2026-11-24', to: '2026-11-24' };
  const rows = [
    { key: 'd', label: 'Device', value: 10000, amount: 10000, base: 50000, excluded: 0 },
    { key: 'b', label: 'Biological', value: 30000, amount: 30000, base: 90000, excluded: 1 },
  ];
  read.mockImplementation(({ chart }) => ({
    data: { period, excludedLines: 1, rows: chart === 'profitCategory' ? rows : [] },
  }));
  render(
    <VisualReports
      initialReport="Profit"
      initialPeriod={period}
      initialBranch="main"
      branches={[{ id: 'main', name: 'Main' }]}
      currency="PKR"
      today={period.to}
    />
  );
  choose('Figures to show', 'profitCategory');
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  const scope =
    'Main · 2026-11-24 · 1 line excluded across the whole period due to a missing ledger posting.';
  fireEvent.change(search, { target: { value: 'DEVI' } });
  const filtered = await exportFigures();
  expect(filtered.getCell('A2').value).toBe('Filtered results · Showing 1 of 2 rows. · ' + scope);
  expect(JSON.stringify(filtered.getSheetValues())).not.toContain('DEVI');
  expect(filtered.getColumn(1).values.slice(4)).toEqual(['Device']);
  expect(filtered.getCell('B4').value).toBe(100);
  expect(filtered.getCell('C4').value).toBe(500);
  expect(filtered.getCell('D4').value).toBe(0);
  expectPrintScope('Filtered results · Showing 1 of 2 rows.');

  fireEvent.change(search, { target: { value: 'No match' } });
  expect(screen.getByRole('button', { name: 'Export to Excel' })).toBeDisabled();
  fireEvent.change(search, { target: { value: '' } });
  const full = await exportFigures();
  expect(full.getCell('A2').value).toBe(scope);
  expect(full.getColumn(1).values.slice(4)).toEqual(['Biological', 'Device']);
  expect(full.getColumn(2).values.slice(4)).toEqual([300, 100]);
  expect(full.getColumn(4).values.slice(4)).toEqual([1, 0]);

  fireEvent.change(search, { target: { value: 'i' } });
  const allMatching = await exportFigures();
  expect(allMatching.getCell('A2').value).toBe(scope);
  expect(allMatching.rowCount).toBe(5);
});

it('hides the ranking toggle during search and restores the chosen list size', async () => {
  await renderRankedFigures();
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  const toggle = () => screen.queryByRole('button', { name: /^Show (all 12|first 10)$/ });
  const last = () => screen.queryByRole('button', { name: 'Medicine 11' });
  const filter = () => {
    fireEvent.change(search, { target: { value: 'Medicine' } });
    expect(last()).toBeVisible();
    expect(toggle()).toBeNull();
    expect(screen.getByText('Excel includes the full ranked list.')).toBeVisible();
    fireEvent.change(search, { target: { value: '' } });
  };
  filter();
  expect(last()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
  filter();
  expect(last()).toBeVisible();
  expect(toggle()).toHaveAccessibleName('Show first 10');
  expect(toggle()).toHaveAttribute('aria-expanded', 'true');
});

it.each([
  { count: 10, query: 'Medicine 8', visible: ['Medicine 8'] },
  { count: 3, query: 'No match', visible: [] },
])('explains a short ranking export for "$query"', async ({ count, query, visible }) => {
  const rows = await renderRankedFigures(false, 'highest', rankedRows().slice(0, count));
  const labels = rows.map((row) => row.label);
  const search = screen.getByRole('searchbox', { name: 'Search figures' });
  const notice = 'Excel includes the full ranked list.';
  const toggle = () => screen.queryByRole('button', { name: /^Show (all|first) / });
  const medicines = () =>
    screen.queryAllByRole('button', { name: /^Medicine / }).map((button) => button.textContent);

  expect(screen.queryByText(notice)).toBeNull();
  expect(toggle()).toBeNull();
  fireEvent.change(search, { target: { value: query } });
  expect(medicines()).toEqual(visible);
  expect(toggle()).toBeNull();
  expect(screen.getByText(notice)).toBeVisible();
  const sheet = await exportFigures();
  expect(sheet.getColumn(1).values.slice(4)).toEqual(labels);

  fireEvent.change(search, { target: { value: '' } });
  expect(medicines()).toEqual(labels);
  expect(toggle()).toBeNull();
  expect(screen.queryByText(notice)).toBeNull();
});

it.each<['highest' | 'lowest', string, string]>([
  ['highest', 'descending', 'ascending'],
  ['lowest', 'ascending', 'descending'],
])('reverses and restores the %s ranking at a tied cutoff', async (ranking, initial, reverse) => {
  const rows = rankedRows();
  if (ranking === 'lowest') rows.reverse();
  // The server breaks equal margins by label before key, including at the tenth row.
  rows[9] = { ...rows[9]!, key: 'z', label: 'Alpha' };
  rows[10] = { ...rows[9]!, key: 'a', label: 'Zeta' };
  const labels = rows.map((row) => row.label);
  await renderRankedFigures(false, ranking, rows);
  const value = screen.getByRole('button', { name: /^Value/ });
  const group = screen.getByRole('button', { name: /^Group/ });
  const visible = () =>
    screen.getAllByRole('button', { name: /^(Medicine |Alpha|Zeta)/ }).map((b) => b.textContent);
  const expectRanked = () => {
    expect(value.closest('th')).toHaveAttribute('aria-sort', initial);
    expect(visible()).toEqual(labels.slice(0, 10));
  };

  expectRanked();
  fireEvent.click(value);
  expect(value.closest('th')).toHaveAttribute('aria-sort', reverse);
  expect(visible()[0]).toBe(labels.at(-1));
  fireEvent.click(value);
  expectRanked();

  fireEvent.click(group);
  expect(group.closest('th')).toHaveAttribute('aria-sort', 'ascending');
  expect(visible()[0]).toBe('Alpha');
  fireEvent.click(value);
  expectRanked();
  const sheet = await exportFigures();
  expect(sheet.getColumn(1).values.slice(4)).toEqual(labels);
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
  expect(screen.getByText('No recent stockout alerts for the selected branches.')).toBeVisible();
});

it('labels stockout units per alert in the chart, figures and Excel', async () => {
  const period = { from: '2026-11-24', to: '2026-11-24' };
  const rows = [{ key: 'm', label: 'Medicine', value: 5, amount: 5, base: 0, excluded: 0 }];
  read.mockImplementation(({ chart }) => ({
    data: { period, rows: chart === 'stockout' ? rows : [] },
  }));
  render(
    <VisualReports
      initialReport="Stock"
      initialPeriod={period}
      access={{ Stock: true }}
      branches={[]}
      currency="PKR"
      today={period.to}
    />
  );
  const scope = 'Units needed when each alert was calculated · Check Inventory for later changes';
  expect(screen.getByText('Out-of-stock alerts · ' + scope + '.')).toBeVisible();

  choose('Figures to show', 'stockout');
  const figures = screen.getByRole('region', { name: 'Out of stock · figures' });
  expect(within(figures).getByText('5 units')).toBeVisible();
  const branchScope = 'All available branches · ' + scope;
  expect(screen.getByText(branchScope)).toBeVisible();
  const sheet = await exportFigures();
  expect(sheet.getCell('A2').value).toBe(branchScope);
  expect(sheet.getCell('B4').value).toBe(5);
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

it.each<['Returns' | 'Imported history' | 'Profit', string, string, string, number]>([
  ['Returns', 'returnsDay', 'returnRate', 'Return rate', 20],
  ['Imported history', 'importedDay', 'importedRate', 'Imported refund rate', 0],
  ['Profit', 'profitDay', 'marginDay', 'Gross margin by day', 20],
])('keeps gaps unavailable in %s daily rates', (report, main, rate, title, second) => {
  const period = { from: '2026-06-01', to: '2026-06-10' };
  const dates = Array.from({ length: 10 }, (_, i) => '2026-06-' + String(i + 1).padStart(2, '0'));
  const rates = [10, second, 30].map((value, i) => {
    const key = i === 2 ? period.to : dates[i]!;
    return { key, label: key, amount: value * 100, base: 10000, value, excluded: 0 };
  });
  const daily = rates.map((row) =>
    main === 'importedDay'
      ? { ...row, amount: row.base, base: row.amount, value: row.base }
      : { ...row, value: row.amount }
  );
  read.mockImplementation(({ chart, previous }) => ({
    data: {
      period: previous ? { from: '2026-05-22', to: '2026-05-31' } : period,
      coverage: report === 'Imported history' ? period : null,
      rows: previous ? [] : chart === rate ? rates : chart === main ? daily : [],
    },
  }));
  render(
    <VisualReports
      initialReport={report}
      initialPeriod={period}
      branches={[{ id: 'main', name: 'Main' }]}
      access={{ 'Imported history': true }}
      currency="PKR"
      today={period.to}
    />
  );

  // The details and the chart's categorical x-axis share the same ordered points.
  const figure = within(screen.getByRole('figure', { name: title }));
  fireEvent.click(figure.getByText('Chart values and details'));
  expect(figure.getAllByRole('rowheader').map((cell) => cell.textContent)).toEqual(dates);
  expect(figure.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
    '10%',
    second + '%',
    ...Array(7).fill('Unavailable'),
    '30%',
  ]);
});

const operations = () => screen.getByRole('link', { name: 'Operational reports' });
const choose = (name: string, value: string) =>
  fireEvent.change(selectFieldControl(screen.getByRole('combobox', { name })), {
    target: { value },
  });

it('retries only the full ranked figures when their first load fails', async () => {
  const period = { from: '2026-11-24', to: '2026-11-24' };
  const title = 'Medicines with the highest margin';
  const rows = rankedRows();
  const retry = Promise.withResolvers<void>();
  type Input = { chart: string; allRankedFigures?: boolean };
  const request = vi.fn(async ({ chart, allRankedFigures }: Input) => {
    if (allRankedFigures) {
      await retry.promise;
      return { period, rows };
    }
    return { period, rows: chart === 'topMargin' ? rows.slice(0, 10) : [] };
  });
  read.mockImplementation(function useVisualChart(
    input: Input,
    options: { enabled?: boolean; retry: boolean }
  ) {
    return useQuery({ ...options, queryKey: [input], queryFn: () => request(input) });
  });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <VisualReports
        initialReport="Profit"
        initialPeriod={period}
        initialBranch="main"
        branches={[{ id: 'main', name: 'Main' }]}
        currency="PKR"
        today={period.to}
      />
    </QueryClientProvider>
  );
  try {
    const chart = within(await screen.findByRole('figure', { name: title }));
    const input = {
      chart: 'topMargin',
      preset: 'custom',
      custom: period,
      branchId: 'main',
      previous: false,
      allRankedFigures: true,
    };
    const excel = { name: 'Export to Excel' };
    const print = { name: 'Print / Save as PDF' };
    const expectUnavailable = () => {
      expect(screen.queryByRole('region', { name: title + ' · figures' })).toBeNull();
      expect(screen.queryByRole('button', excel)).toBeNull();
      expect(screen.queryByRole('button', print)).toBeNull();
    };
    request.mockClear();
    request.mockRejectedValueOnce(new Error('Interrupted ranking'));
    choose('Figures to show', 'topMargin');
    const again = await screen.findByRole('button', { name: 'Retry figures' });
    expect(screen.getByRole('alert')).toHaveTextContent('Figures could not be loaded.');
    expectUnavailable();
    expect(request.mock.calls).toEqual([[input]]);
    fireEvent.click(chart.getByText('Chart values and details'));
    const medicine = chart.getByRole('button', { name: 'Medicine 0' });
    expect(medicine).toBeVisible();

    fireEvent.click(again);
    await screen.findByText('Loading figures…');
    expect(screen.queryByRole('button', { name: 'Retry figures' })).toBeNull();
    expectUnavailable();
    expect(medicine).toBeVisible();

    await act(async () => {
      retry.resolve();
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Show all 12' }));
    const figures = screen.getByRole('region', { name: title + ' · figures' });
    expect(within(figures).getByRole('button', { name: 'Medicine 11' })).toBeVisible();
    expect(screen.getByRole('button', excel)).toBeEnabled();
    expect(screen.getByRole('button', print)).toBeEnabled();
    expect(request.mock.calls).toEqual([[input], [input]]);
  } finally {
    unmount();
    client.clear();
    read.mockReset();
  }
});

it.each([1, 0])('checks empty margin ranking actions (exclusions %i)', async (excludedLines) => {
  const period = { from: '2026-11-24', to: '2026-11-24' };
  read.mockReturnValue({ data: { period, excludedLines, rows: [] } });
  render(
    <VisualReports
      initialReport="Profit"
      initialPeriod={period}
      initialBranch="main"
      branches={[{ id: 'main', name: 'Main' }]}
      currency="PKR"
      today={period.to}
    />
  );
  choose('Figures to show', 'topMargin');
  const title = 'Medicines with the highest margin';
  const figures = screen.getByRole('region', { name: title + ' · figures' });
  expectPrintScope();
  expect(within(figures).queryAllByRole('cell')).toHaveLength(0);
  const print = screen.getByRole('button', { name: 'Print / Save as PDF' });
  const excel = screen.getByRole('button', { name: 'Export to Excel' });
  if (!excludedLines) {
    expect(print).toBeDisabled();
    expect(excel).toBeDisabled();
    return;
  }

  const scope =
    'Main · 2026-11-24 · 1 line excluded across the whole period due to a missing ledger posting.';
  const disclosure = screen.getByText(scope);
  expect(disclosure).toBeVisible();
  expect(disclosure.closest('[class~="print:hidden"]')).toBeNull();
  expect(print).toBeEnabled();
  expect(excel).toBeEnabled();
  const dialog = vi.spyOn(window, 'print').mockImplementation(() => {});
  try {
    fireEvent.click(print);
    expect(dialog).toHaveBeenCalledOnce();
  } finally {
    dialog.mockRestore();
  }
  const sheet = await exportFigures();
  expect(sheet.getCell('A1').value).toBe(title);
  expect(sheet.getCell('A2').value).toBe(scope);
  expect(sheet.getCell('D3').value).toBe('Excluded lines');
  expect(sheet.rowCount).toBe(3);
});

it('keeps unranked exclusions in printable margin figures and Excel', async () => {
  const period = { from: '2026-11-24', to: '2026-11-24' };
  // A second medicine has only an unposted sale and cannot enter the margin rankings.
  const row = { key: 'a', label: 'Medicine A', value: 25, amount: 500, base: 2000, excluded: 0 };
  read.mockImplementation(({ chart }) => ({
    data: {
      period,
      excludedLines: 1,
      rows: chart === 'topMargin' || chart === 'bottomMargin' ? [row] : [],
    },
  }));
  render(
    <VisualReports
      initialReport="Profit"
      initialPeriod={period}
      initialBranch="main"
      branches={[{ id: 'main', name: 'Main' }]}
      currency="PKR"
      today={period.to}
    />
  );
  choose('Figures to show', 'topMargin');
  const sheet = await exportFigures();
  const note = '1 line excluded across the whole period due to a missing ledger posting.';
  const scope = 'Main · 2026-11-24 · ' + note;
  expect(sheet.getCell('A2').value).toBe(scope);
  expect(sheet.getCell('A4').value).toBe('Medicine A');
  expect(sheet.getCell('B4').value).toBe(0.25);
  expect(sheet.getCell('C4').value).toBe(20);
  expect(sheet.getCell('D4').value).toBe(0);
  const disclosure = screen.getByText(scope);
  expect(disclosure).toBeVisible();
  expect(disclosure.closest('[class~="print:hidden"]')).toBeNull();

  // An unmatched search still exports the full ranking but has nothing to print.
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search figures' }), {
    target: { value: 'No match' },
  });
  expect(screen.getByText('No matching groups. Change the search.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Print / Save as PDF' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Export to Excel' })).toBeEnabled();

  read.mockReturnValue({ data: { period, excludedLines: 0, rows: [] } });
  fireEvent.click(screen.getByRole('button', { name: 'Sales' }));
  expect(screen.getByText('Main · 2026-11-24')).toBeVisible();
  expect(screen.queryByText(/excluded across the whole period/i)).toBeNull();
});

it('shows imported weekday sales and refunds and opens the contributing daily summaries', () => {
  const title = 'Imported sales and refunds by weekday';
  const period = { from: '2026-11-17', to: '2026-11-24' };
  const daily = [
    {
      key: period.from,
      label: 'Abuzar daily summary · 2026-11-17',
      amount: 500,
      value: 500,
      base: 0,
      excluded: 0,
    },
    {
      key: period.to,
      label: 'Abuzar daily summary · 2026-11-24',
      amount: 800,
      value: 800,
      base: 40,
      excluded: 0,
    },
  ];
  read.mockImplementation(({ chart, bucket }) => ({
    data: {
      period,
      coverage: { from: '2025-01-01', to: period.to },
      rows:
        chart !== 'importedWeekday'
          ? []
          : bucket === '2'
            ? daily
            : [{ key: '2', label: 'Tuesday', amount: 1300, value: 1300, base: 40, excluded: 0 }],
    },
  }));
  render(
    <VisualReports
      initialReport="Imported history"
      initialPeriod={period}
      initialBranch="main"
      branches={[{ id: 'main', name: 'Main' }]}
      currency="PKR"
      today={period.to}
      access={{ 'Imported history': true }}
    />
  );
  expect(
    screen.getByText(/grouped by weekday.*Imported from Abuzar · 2025-01-01 to 2026-11-24/)
  ).toBeVisible();
  const figure = within(screen.getByRole('figure', { name: title }));
  fireEvent.click(figure.getByText('Chart values and details'));
  expect(figure.getByRole('columnheader', { name: 'Refunds' })).toBeVisible();
  expect(figure.getByText('PKR 13.00')).toBeVisible();
  expect(figure.getByText('PKR 0.40')).toBeVisible();
  fireEvent.click(figure.getByRole('button', { name: 'Tuesday' }));
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({
      chart: 'importedWeekday',
      branchId: 'main',
      custom: period,
      bucket: '2',
      offset: 0,
    }),
    expect.anything()
  );
  for (const day of daily) expect(screen.getByText(day.label)).toBeVisible();
  expect(screen.getByText('PKR 8.00 · Refunds PKR 0.40')).toBeVisible();
  choose('Figures to show', 'importedWeekday');
  const figures = within(screen.getByRole('region', { name: title + ' · figures' }));
  expect(figures.getByRole('button', { name: 'Tuesday' })).toBeVisible();
  expect(figures.getByRole('columnheader', { name: 'Refunds' })).toBeVisible();
  expect(figures.getByText('PKR 0.40')).toBeVisible();
});

function renderSalesDirectory() {
  const day = '2026-11-24';
  const garden = { id: 'a', name: 'Garden' };
  const riverside = { id: 'b', name: 'Riverside' };
  const period = { from: day, to: day };
  read.mockImplementation(({ chart, branchId, previous }) => {
    const amount = branchId === 'b' ? 2500 : branchId === 'a' ? 1000 : 3500;
    // A disabled observer may still return the previous result for its branch.
    return {
      data: {
        period: previous ? { from: '2026-11-23', to: '2026-11-23' } : period,
        rows:
          chart === 'salesDay' && !previous
            ? [{ key: day, label: day, value: amount, amount, base: 0, excluded: 0 }]
            : [],
      },
    };
  });
  const report = (branches: (typeof garden)[]) => (
    <VisualReports
      initialReport="Sales"
      initialPeriod={period}
      today={day}
      currency="PKR"
      branches={branches}
    />
  );
  const view = render(report([garden, riverside]));
  choose('Branch', riverside.id);
  const figures = () => screen.getByRole('region', { name: 'Sales by day · figures' });
  expect(within(figures()).getByText('PKR 25.00')).toBeVisible();
  expect(screen.getByText('Riverside · 2026-11-24')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Export to Excel' })).toBeEnabled();
  read.mockClear();
  return {
    figures,
    update: (branches: (typeof garden)[]) => view.rerender(report(branches)),
    garden,
    riverside,
  };
}

it.each(['previous', 'current'])('turning comparison off with %s records open', async (period) => {
  renderSalesDirectory();
  const figure = within(screen.getByRole('figure', { name: 'Sales by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  const name = period === 'previous' ? 'Previous period, 2026-11-23' : '2026-11-24';
  const origin = figure.getByRole('button', { name });
  origin.focus();
  fireEvent.click(origin);
  const panel = document.getElementById('visual-report-details')!;
  await waitFor(() => expect(panel).toHaveFocus());

  const toggle = screen.getByRole('switch', { name: 'Compare with previous period' });
  toggle.focus();
  fireEvent.click(toggle);
  expect(toggle).not.toBeChecked();
  expect(toggle).toHaveFocus();
  if (period === 'previous') {
    expect(panel).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Close details' })).toBeNull();
  } else {
    expect(panel).toBeVisible();
    panel.focus();
    fireEvent.keyDown(panel, { key: 'Escape' });
    await waitFor(() => expect(origin).toHaveFocus());
  }
});

function expectFilterError(message: string, ...fields: HTMLElement[]) {
  const alert = screen.getByRole('alert');
  expect(screen.getByText(message)).toBe(alert);
  const disabled = screen.getByRole('button', { name: 'Operational reports' });
  expect(disabled).toBeDisabled();
  for (const field of fields) expect(field).toHaveAttribute('aria-invalid', 'true');
  for (const control of [...fields, disabled]) {
    expect(control).toBeVisible();
    expect(control).toHaveAttribute('aria-describedby', alert.id);
    expect(control).toHaveAccessibleDescription(message);
  }
}

function expectFilterErrorCleared(...fields: HTMLElement[]) {
  expect(screen.queryByRole('alert')).toBeNull();
  for (const field of fields) {
    expect(field).toBeVisible();
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(field).not.toHaveAttribute('aria-describedby');
    expect(field).not.toHaveAccessibleDescription();
  }
}

it('waits for a valid branch choice when the selected branch disappears', () => {
  const { update, garden, figures } = renderSalesDirectory();
  update([garden]);

  const allScope = 'All available branches · 2026-11-24';
  expect(screen.queryByText(allScope)?.textContent ?? null).toBeNull();
  const branch = screen.getByRole('combobox', { name: 'Branch' });
  expect(branch).toBeEnabled();
  expectFilterError(
    'This branch is no longer available. Choose another branch or all available branches.',
    branch
  );
  expect(screen.queryByRole('link', { name: 'Operational reports' })).toBeNull();
  expect(screen.queryAllByText('PKR 25.00')).toHaveLength(0);
  expect(screen.queryByRole('figure')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Sales by day · figures' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Export to Excel' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Print / Save as PDF' })).toBeNull();
  for (const [, options] of read.mock.calls) expect(options.enabled).toBe(false);

  choose('Branch', garden.id);
  expectFilterErrorCleared(branch);
  expect(screen.getByText('Garden · 2026-11-24')).toBeVisible();
  expect(within(figures()).getByText('PKR 10.00')).toBeVisible();
  expect(screen.getByRole('figure', { name: 'Sales by day' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Export to Excel' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Print / Save as PDF' })).toBeEnabled();
  expect(operations()).toHaveAttribute(
    'href',
    '/pharmacy/reports/operations?branch=a&from=2026-11-24&to=2026-11-24'
  );
});

it('keeps the selected branch when only its name changes', () => {
  const { update, garden, riverside, figures } = renderSalesDirectory();
  update([garden, { ...riverside, name: 'River Road' }]);

  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('Riverside · 2026-11-24')).toBeNull();
  expect(screen.getByText('River Road · 2026-11-24')).toBeVisible();
  expect(within(figures()).getByText('PKR 25.00')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Export to Excel' })).toBeEnabled();
  expect(operations()).toHaveAttribute(
    'href',
    '/pharmacy/reports/operations?branch=b&from=2026-11-24&to=2026-11-24'
  );
});

it('links the active branch and preset dates, including mixed closing days and clearing the branch', () => {
  read.mockReturnValue({ data: undefined, isError: false });
  render(
    <VisualReports
      initialReport="Sales"
      today="2026-12-01"
      currency="PKR"
      branches={[
        { id: 'early', name: 'Early', today: '2026-12-01' },
        { id: 'late & west', name: 'Late', today: '2026-11-30' },
      ]}
    />
  );
  const path = '/pharmacy/reports/operations?';
  expect(operations()).toHaveAttribute('href', path + 'from=2026-11-01&to=2026-12-01');
  choose('Branch', 'late & west');
  expect(operations()).toHaveAttribute(
    'href',
    path + 'branch=late+%26+west&from=2026-11-01&to=2026-11-30'
  );
  choose('Period', 'today');
  expect(operations()).toHaveAttribute(
    'href',
    path + 'branch=late+%26+west&from=2026-11-30&to=2026-11-30'
  );
  expect(operations()).toBeVisible();
  expect(operations()).toHaveClass('print:hidden');
  const heading = screen.getByRole('heading', { level: 1, name: 'Reports' });
  expect(heading.closest('[class~="print:hidden"]')).toBeNull();
  choose('Branch', '');
  expect(operations()).toHaveAttribute('href', path + 'from=2026-11-30&to=2026-12-01');
});

it('uses the current chart business dates after a cutoff, never comparison dates', () => {
  read.mockImplementation(({ previous }) => ({
    data: {
      rows: [],
      period: previous
        ? { from: '2026-11-30', to: '2026-11-30' }
        : { from: '2026-12-01', to: '2026-12-01' },
    },
  }));
  render(
    <VisualReports
      initialReport="Sales"
      today="2026-11-30"
      currency="PKR"
      branches={[{ id: 'east', name: 'East' }]}
      initialBranch="east"
    />
  );
  expect(operations()).toHaveAttribute(
    'href',
    '/pharmacy/reports/operations?branch=east&from=2026-12-01&to=2026-12-01'
  );
});

it('carries both edited dates through 90 inclusive days, and prevents invalid or over-limit navigation', () => {
  read.mockReturnValue({ data: undefined, isError: false });
  render(
    <VisualReports
      initialReport="Sales"
      today="2026-12-01"
      currency="PKR"
      branches={[{ id: 'east', name: 'East' }]}
      initialBranch="east"
      initialPeriod={{ from: '2026-01-02', to: '2026-01-15' }}
    />
  );
  const setDate = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  setDate('From', '2026-01-01');
  setDate('To', '2026-03-31');
  expect(operations()).toHaveAttribute(
    'href',
    '/pharmacy/reports/operations?branch=east&from=2026-01-01&to=2026-03-31'
  );
  setDate('To', '2026-04-01');
  expect(screen.queryByRole('link', { name: 'Operational reports' })).not.toBeInTheDocument();
  const disabled = screen.getByRole('button', { name: 'Operational reports' });
  const reason = screen.getByText(/90 days or less/);
  expect(disabled).toBeDisabled();
  expect(reason).toBeVisible();
  expect(reason).toHaveAttribute('role', 'status');
  expect(disabled).toHaveAccessibleDescription(/90 days or less/);
  const navigation = disabled.closest('[class~="print:hidden"]');
  expect(navigation).not.toBeNull();
  expect(navigation).toContainElement(reason);
  setDate('To', '');
  expect(screen.queryByRole('link', { name: 'Operational reports' })).not.toBeInTheDocument();
  expect(reason).not.toBeInTheDocument();
  const from = screen.getByLabelText('From');
  const to = screen.getByLabelText('To');
  expectFilterError('Choose valid start and end dates.', from, to);

  setDate('To', '2026-03-30');
  expectFilterErrorCleared(from, to);
  expect(operations()).toHaveAttribute(
    'href',
    '/pharmacy/reports/operations?branch=east&from=2026-01-01&to=2026-03-30'
  );
  setDate('To', '');
  choose('Period', 'lastMonth');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(operations()).toHaveAttribute(
    'href',
    '/pharmacy/reports/operations?branch=east&from=2026-11-01&to=2026-11-30'
  );
});
it('keeps the selected chart day on every page of details after a branch closes', () => {
  const periodAnchor = '2026-11-30T23:30:00.000Z';
  read.mockImplementation(({ bucket, previous, offset }) => ({
    data: {
      periodAnchor,
      period: { from: '2026-11-30', to: '2026-11-30' },
      rows:
        previous || bucket
          ? []
          : [
              {
                key: '2026-11-30',
                label: '2026-11-30',
                amount: 20000,
                value: 20000,
                base: 0,
                excluded: 0,
              },
            ],
      more: !!bucket && offset === 0,
    },
  }));
  render(
    <VisualReports
      initialReport="Sales"
      today="2026-11-30"
      branches={[{ id: 'late', name: 'Late' }]}
      currency="PKR"
    />
  );
  const figure = within(screen.getByRole('figure', { name: 'Sales by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  fireEvent.click(figure.getByRole('button', { name: '2026-11-30' }));
  fireEvent.click(screen.getByRole('button', { name: 'Next records' }));
  for (const offset of [0, 50]) {
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ chart: 'salesDay', bucket: '2026-11-30', periodAnchor, offset }),
      expect.anything()
    );
  }
});

it.each(['Retry records', 'Previous records'])('%s after a page two error', async (action) => {
  const day = '2026-11-30';
  const period = { from: day, to: day };
  const periodAnchor = '2026-11-30T23:30:00.000Z';
  const first = Array.from({ length: 50 }, (_, i) => ({
    key: String(i + 1),
    label: 'Posted line ' + (i + 1),
    amount: 1000,
    base: 2000,
    excluded: 0,
  }));
  const last = { key: '51', label: 'Missing posting 51', amount: 0, base: 0, excluded: 1 };
  const retry = Promise.withResolvers<void>();
  type Input = { chart: string; previous?: boolean; bucket?: string; offset?: number };
  const request = vi.fn(async ({ chart, previous, bucket, offset }: Input) => {
    if (!bucket) {
      const profit = chart === 'profitDay' && !previous;
      const total = {
        key: day,
        label: day,
        value: 50000,
        amount: 50000,
        base: 100000,
        excluded: 1,
      };
      return { period, periodAnchor, rows: profit ? [total] : [], excludedLines: profit ? 1 : 0 };
    }
    if (offset === 0) return { period, rows: first, more: true };
    await retry.promise;
    return { period, rows: [last], more: false };
  });
  // Count requests at the query boundary so React rerenders do not inflate the total.
  read.mockImplementation(function useVisualChart(
    input: Input,
    options: { enabled?: boolean; retry: boolean }
  ) {
    return useQuery({ ...options, queryKey: [input], queryFn: () => request(input) });
  });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <VisualReports
        initialReport="Profit"
        initialBranch="main"
        branches={[{ id: 'main', name: 'Main' }]}
        initialPeriod={period}
        today={day}
        currency="PKR"
      />
    </QueryClientProvider>
  );
  try {
    const figure = within(await screen.findByRole('figure', { name: 'Gross profit by day' }));
    fireEvent.click(figure.getByText('Chart values and details'));
    const origin = figure.getByRole('button', { name: day });
    const detail = {
      chart: 'profitDay',
      preset: 'custom',
      custom: period,
      branchId: 'main',
      bucket: day,
      periodAnchor,
    };
    const pageOne = { ...detail, offset: 0 };
    const pageTwo = { ...detail, offset: 50 };
    request.mockClear();
    origin.focus();
    fireEvent.click(origin);
    const panel = document.getElementById('visual-report-details')!;
    const records = within(panel);
    await records.findByText('Posted line 50');
    await waitFor(() => expect(panel).toHaveFocus());

    const next = records.getByRole('button', { name: 'Next records' });
    request.mockRejectedValueOnce(new Error('Interrupted read'));
    next.focus();
    fireEvent.click(next);
    await records.findByText(/The records could not be loaded/);
    const again = records.getByRole('button', { name: 'Retry records' });
    expect(panel).toHaveFocus();
    expect(request.mock.calls).toEqual([[pageOne], [pageTwo]]);
    expect(records.queryByRole('listitem')).toBeNull();
    if (action === 'Retry records') {
      again.focus();
      fireEvent.click(again);
      await records.findByText('Loading records…');
      expect(panel).toHaveFocus();
      expect(records.queryByRole('button', { name: 'Retry records' })).toBeNull();
      expect(records.queryByRole('button', { name: 'Previous records' })).toBeNull();
      expect(records.getByRole('button', { name: 'Close details' })).toBeEnabled();

      await act(async () => {
        retry.resolve();
      });
      await records.findByText(last.label);
      expect(records.getAllByRole('listitem')).toHaveLength(1);
      expect(records.getByText('Excluded')).toBeVisible();
      expect(panel).toHaveFocus();
      expect(figure.getByText('PKR 500.00')).toBeVisible();
      expect(request.mock.calls).toEqual([[pageOne], [pageTwo], [pageTwo]]);
    }

    const callsBeforeBack = request.mock.calls.length;
    const previous = records.getByRole('button', { name: 'Previous records' });
    previous.focus();
    fireEvent.click(previous);
    await records.findByText('Posted line 1');
    expect(request).toHaveBeenCalledTimes(callsBeforeBack);
    expect(records.queryByRole('button', { name: 'Retry records' })).toBeNull();
    expect(records.getAllByRole('listitem')).toHaveLength(50);
    expect(panel).toHaveFocus();

    // A failed background refresh can leave data in the cache. Keep those rows off screen.
    request.mockRejectedValueOnce(new Error('Interrupted refresh'));
    await act(async () => {
      await client.refetchQueries({ queryKey: [pageOne], exact: true });
    });
    await records.findByRole('button', { name: 'Retry records' });
    expect(client.getQueryData([pageOne])).toBeDefined();
    expect(records.queryByRole('button', { name: 'Previous records' })).toBeNull();
    expect(records.queryByRole('listitem')).toBeNull();
    expect(panel).toHaveFocus();
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(panel).not.toBeInTheDocument();
    await waitFor(() => expect(origin).toHaveFocus());
  } finally {
    unmount();
    client.clear();
    read.mockReset();
  }
});

it('preserves the last comparison point across disjoint previous branch months', () => {
  const periodAnchor = '2026-11-30T23:30:00.000Z';
  const comparisonDates = [
    ...Array.from({ length: 30 }, (_, i) => '2026-10-' + String(i + 2).padStart(2, '0')),
    '2026-11-30',
  ];
  read.mockImplementation(({ previous, bucket }) => ({
    data: {
      periodAnchor: previous ? periodAnchor : '2026-11-30T23:30:01.000Z',
      period: previous
        ? { from: '2026-10-02', to: '2026-11-30' }
        : { from: '2026-11-01', to: '2026-12-01' },
      comparisonDates: previous ? comparisonDates : undefined,
      rows:
        previous && !bucket
          ? [
              {
                key: '2026-11-30',
                label: '2026-11-30',
                amount: 20000,
                value: 20000,
                base: 0,
                excluded: 0,
              },
            ]
          : [],
    },
  }));
  render(
    <VisualReports
      initialReport="Sales"
      today="2026-12-01"
      branches={[
        { id: 'east', name: 'East' },
        { id: 'late', name: 'Late' },
      ]}
      currency="PKR"
    />
  );
  const figure = within(screen.getByRole('figure', { name: 'Sales by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  const button = figure.getByRole('button', { name: 'Previous period, 2026-11-30' });
  expect(button).toHaveTextContent('PKR 200.00');
  expect(figure.queryByRole('button', { name: 'Previous period, 2026-11-01' })).toBeNull();
  fireEvent.click(button);
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ previous: true, bucket: '2026-11-30', periodAnchor }),
    expect.anything()
  );
});

it('aligns previous stock by last close and opens the figures with the current clock', () => {
  const periodAnchor = '2026-11-30T23:30:00.000Z';
  read.mockImplementation(({ chart, previous, bucket }) => {
    const key = previous ? '2026-11-30' : '2026-12-01';
    return {
      data: {
        periodAnchor,
        period: previous ? { from: '2026-10-02', to: key } : { from: '2026-11-01', to: key },
        rows:
          chart === 'stockDay' && !bucket
            ? [{ key, label: key, amount: 400, value: 400, base: 0, excluded: 0 }]
            : [],
      },
    };
  });
  render(
    <VisualReports
      initialReport="Stock"
      access={{ Stock: true }}
      today="2026-12-01"
      branches={[
        { id: 'east', name: 'East' },
        { id: 'late', name: 'Late' },
      ]}
      currency="PKR"
    />
  );
  const figure = within(screen.getByRole('figure', { name: 'Stock value by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  const last = figure.getByRole('button', { name: '2026-12-01' }).closest('tr')!;
  expect(
    within(last).getByRole('button', { name: 'Previous period, 2026-11-30' })
  ).toHaveTextContent('PKR 4.00');
  const figures = within(screen.getByRole('region', { name: 'Stock value by day · figures' }));
  fireEvent.click(figures.getByRole('button', { name: '2026-12-01' }));
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ chart: 'stockDay', bucket: '2026-12-01', periodAnchor }),
    expect.anything()
  );
});

it.each([0, 1])('keeps previous profit in USD with %i excluded current lines', (excluded) => {
  const today = '2026-11-24';
  const prior = '2026-11-23';
  const periodAnchor = '2026-11-24T10:00:00.000Z';
  read.mockImplementation(({ chart, previous, bucket }) => {
    const key = previous ? prior : today;
    const sale = {
      key,
      label: bucket ? 'Sale 42' : key,
      amount: 12345,
      base: 30000,
      value: 12345,
      excluded: 0,
    };
    const missing = { key, label: key, amount: 0, base: 0, value: null, excluded };
    const rows = previous ? [sale] : excluded ? [missing] : [];
    return {
      data: {
        periodAnchor,
        period: { from: key, to: key },
        rows: chart === 'profitDay' ? rows : [],
        postedCurrencies: previous ? ['USD'] : [],
        excludedLines: previous ? 0 : excluded,
      },
    };
  });
  render(
    <VisualReports
      initialReport="Profit"
      initialPeriod={{ from: today, to: today }}
      branches={[{ id: 'main', name: 'Main' }]}
      today={today}
      currency="PKR"
    />
  );
  const figure = within(screen.getByRole('figure', { name: 'Gross profit by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  const button = figure.getByRole('button', { name: 'Previous period, ' + prior });
  expect(button).toHaveTextContent('USD 123.45');
  expect(figure.queryByText('PKR 123.45')).toBeNull();
  expect(figure.getByRole('cell', { name: 'Unavailable' })).toBeVisible();
  fireEvent.click(button);
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ chart: 'profitDay', previous: true, bucket: prior, periodAnchor }),
    expect.anything()
  );
  expect(screen.getByText('Sale 42').closest('li')).toHaveTextContent('USD 123.45');
});

it('keeps overlapping branch comparisons in totals only', () => {
  // At 04:30 in Karachi the branches compare February to Jan 4–31 and March to Jan 29–Feb 28.
  const periodAnchor = '2026-03-31T23:30:00.000Z';
  const comparisonDates = Array.from({ length: 56 }, (_, i) =>
    new Date(Date.UTC(2026, 0, 4 + i)).toISOString().slice(0, 10)
  );
  read.mockImplementation(({ preset, chart, previous, bucket }) => {
    const key = previous ? '2026-02-28' : '2026-03-31';
    const amount = previous ? 20000 : 25000;
    const last = preset === 'lastMonth';
    return {
      data: {
        periodAnchor,
        period: last
          ? { from: previous ? '2026-01-04' : '2026-02-01', to: key }
          : { from: '2026-03-01', to: '2026-04-01' },
        comparisonDates: last && previous ? comparisonDates : undefined,
        rows:
          last && chart === 'salesDay' && !bucket
            ? [{ key, label: key, amount, value: amount, base: 0, excluded: 0 }]
            : [],
      },
    };
  });
  render(
    <VisualReports
      initialReport="Sales"
      today="2026-04-01"
      branches={[
        { id: 'late', name: 'Late', today: '2026-03-31' },
        { id: 'midnight', name: 'Midnight', today: '2026-04-01' },
      ]}
      currency="PKR"
    />
  );
  choose('Period', 'lastMonth');
  expect(screen.getByText('Up PKR 50.00')).toBeVisible();
  expect(
    screen.queryByText('Branch dates overlap. Choose one branch to compare individual days.')
  ).toBeInTheDocument();
  const figure = within(screen.getByRole('figure', { name: 'Sales by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  expect(figure.queryByRole('columnheader', { name: 'Previous period' })).toBeNull();
  expect(figure.queryByRole('button', { name: /^Previous period,/ })).toBeNull();
  fireEvent.click(figure.getByRole('button', { name: '2026-03-31' }));
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({
      chart: 'salesDay',
      preset: 'lastMonth',
      bucket: '2026-03-31',
      periodAnchor,
    }),
    expect.anything()
  );
});

function renderSalesAcrossCutoffs() {
  const periodAnchor = '2026-12-01T23:30:00.000Z';
  read.mockImplementation(({ chart, preset, previous, bucket }) => {
    const comparisonDates =
      preset === 'today' ? ['2026-11-30', '2026-12-01'] : ['2026-11-29', '2026-11-30'];
    const key = previous ? '2026-11-30' : '2026-12-01';
    const label = bucket && !previous ? 'Late receipt' : key;
    return {
      data: {
        periodAnchor,
        period: previous
          ? { from: comparisonDates[0], to: comparisonDates[1] }
          : { from: '2026-12-01', to: '2026-12-02' },
        comparisonDates: previous ? comparisonDates : undefined,
        rows:
          chart === 'salesDay'
            ? [{ key, label, amount: 10000, value: 10000, base: 0, excluded: 0 }]
            : [],
      },
    };
  });
  render(
    <VisualReports
      initialReport="Sales"
      today="2026-12-02"
      branches={[
        { id: 'late', name: 'Late', today: '2026-12-01' },
        { id: 'midnight', name: 'Midnight', today: '2026-12-02' },
      ]}
      currency="PKR"
    />
  );
  return periodAnchor;
}

it('compares only totals when branch day pairing conflicts despite equal date counts', () => {
  // At 04:30 in Karachi, Dec 1 compares to Nov 30 at Late and Nov 29 at Midnight.
  const periodAnchor = renderSalesAcrossCutoffs();
  const sales = within(screen.getByText('Total sales').parentElement!);
  expect(sales.getByText('PKR 100.00')).toBeVisible();
  expect(sales.getByText('No change')).toBeVisible();
  expect(screen.getByText('Previous period · 2026-11-29 to 2026-11-30')).toBeVisible();
  expect(
    screen.getByText('Branch dates overlap. Choose one branch to compare individual days.')
  ).toBeVisible();
  const figure = within(screen.getByRole('figure', { name: 'Sales by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  expect(figure.queryByText('Dashed line · Previous period')).toBeNull();
  expect(figure.queryByRole('columnheader', { name: 'Previous period' })).toBeNull();
  expect(figure.queryByRole('button', { name: /^Previous period,/ })).toBeNull();
  const first = figure.getByRole('button', { name: '2026-12-01' });
  expect(first.closest('tr')).toHaveTextContent('PKR 100.00');
  expect(figure.getByRole('button', { name: '2026-12-02' }).closest('tr')).toHaveTextContent(
    'PKR 0.00'
  );
  fireEvent.click(first);
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({
      chart: 'salesDay',
      preset: 'month',
      bucket: '2026-12-01',
      periodAnchor,
    }),
    expect.anything()
  );
  expect(screen.getByText('Late receipt').closest('li')).toHaveTextContent('PKR 100.00');
});

it('keeps branch day pairing when both branches compare today to yesterday', () => {
  renderSalesAcrossCutoffs();
  choose('Period', 'today');
  expect(screen.queryByText(/Branch dates overlap/)).toBeNull();
  const figure = within(screen.getByRole('figure', { name: 'Sales by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  const late = figure.getByRole('button', { name: '2026-12-01' }).closest('tr')!;
  const midnight = figure.getByRole('button', { name: '2026-12-02' }).closest('tr')!;
  expect(
    within(late).getByRole('button', { name: 'Previous period, 2026-11-30' })
  ).toHaveTextContent('PKR 100.00');
  expect(
    within(midnight).getByRole('button', { name: 'Previous period, 2026-12-01' })
  ).toHaveTextContent('PKR 0.00');
});

it('pairs sales and payment comparisons across the Karachi cutoff', () => {
  // Both current reads precede 05:00. A fresh previous read after that would repeat today.
  const today = '2026-11-24';
  const yesterday = '2026-11-23';
  const salesAnchor = '2026-11-24T23:59:58.000Z';
  const paymentAnchor = '2026-11-24T23:59:59.000Z';
  const afterCutoff = '2026-11-25T00:00:00.000Z';
  const comparisons = vi.fn();
  let paymentsReady = false;
  read.mockImplementation(({ chart, preset, previous, periodAnchor, bucket }, options) => {
    if (options.enabled === false) return { isEnabled: false };
    if (preset !== 'today') return {};
    const payment = chart === 'salesPayment';
    if (!payment && chart !== 'salesDay') return {};
    if (payment && !previous && !paymentsReady) return {};
    if (previous && !bucket) comparisons(chart, periodAnchor);

    const anchor = previous ? (periodAnchor ?? afterCutoff) : payment ? paymentAnchor : salesAnchor;
    const day = previous && anchor < afterCutoff ? yesterday : today;
    const amount = payment ? (day === today ? 950 : 700) : day === today ? 1000 : 600;
    const key = payment ? 'CARD' : day;
    const label = payment ? 'Card' : bucket ? 'Receipt 42' : day;
    return {
      data: {
        periodAnchor: anchor,
        period: { from: day, to: day },
        rows: [{ key, label, amount, value: amount, base: 0, excluded: 0 }],
      },
    };
  });
  const report = () => (
    <VisualReports
      initialReport="Sales"
      branches={[{ id: 'main', name: 'Main' }]}
      initialBranch="main"
      today={today}
      currency="PKR"
    />
  );
  const view = render(report());
  choose('Period', 'today');
  expect(comparisons.mock.calls).toContainEqual(['salesDay', salesAnchor]);
  expect(comparisons.mock.calls.some(([chart]) => chart === 'salesPayment')).toBe(false);
  expect(screen.getByText('Up PKR 4.00')).toBeVisible();

  paymentsReady = true;
  view.rerender(report());
  expect(comparisons.mock.calls).toContainEqual(['salesPayment', paymentAnchor]);
  expect(screen.getByText('Up PKR 2.50')).toBeVisible();
  const figure = within(screen.getByRole('figure', { name: 'Sales by day' }));
  fireEvent.click(figure.getByText('Chart values and details'));
  fireEvent.click(figure.getByRole('button', { name: 'Previous period, ' + yesterday }));
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({
      chart: 'salesDay',
      preset: 'today',
      branchId: 'main',
      previous: true,
      periodAnchor: salesAnchor,
      bucket: yesterday,
    }),
    expect.anything()
  );
  expect(screen.getByText('Receipt 42').closest('li')).toHaveTextContent('PKR 6.00');
});

it('keeps the full ranking and its retry on the selected chart’s side of the Karachi cutoff', async () => {
  const rows = rankedRows();
  const periodAnchor = '2026-11-30T23:59:59.999Z';
  const afterCutoff = '2026-12-01T00:00:00.000Z';
  const november = { from: '2026-11-01', to: '2026-11-30' };
  const december = { from: '2026-12-01', to: '2026-12-01' };
  const source = { chart: 'returnMedicine', branchId: 'main', preset: 'month', previous: false };
  const full = { ...source, allRankedFigures: true, periodAnchor };
  type Input = { chart: string; allRankedFigures?: boolean; periodAnchor?: string };
  const ranking = vi.fn(async (input: Input) => {
    if (!input.allRankedFigures) return { periodAnchor, period: november, rows: rows.slice(0, 10) };
    const anchor = input.periodAnchor ?? afterCutoff;
    return anchor < afterCutoff
      ? { periodAnchor: anchor, period: november, rows }
      : { periodAnchor: anchor, period: december, rows: [] };
  });
  read.mockImplementation(function useVisualChart(
    input: Input,
    options: { enabled?: boolean; retry: boolean }
  ) {
    return useQuery({
      ...options,
      queryKey: [input],
      queryFn: () =>
        input.chart === source.chart
          ? ranking(input)
          : { periodAnchor: afterCutoff, period: december, rows: [] },
    });
  });
  const client = new QueryClient();
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <VisualReports
        initialReport="Returns"
        initialBranch="main"
        branches={[{ id: 'main', name: 'Main' }]}
        currency="PKR"
        today={november.to}
      />
    </QueryClientProvider>
  );
  try {
    await screen.findByRole('figure', { name: 'Top returned medicines' });
    ranking.mockRejectedValueOnce(new Error('Interrupted ranking'));
    choose('Figures to show', source.chart);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry figures' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show all 12' }));
    expect(screen.getByText('Main · 2026-11-01 to 2026-11-30')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Medicine 11' })).toBeVisible();
    expect(ranking.mock.calls).toEqual([[source], [full], [full]]);

    ranking.mockRejectedValueOnce(new Error('Interrupted chart refresh'));
    await act(async () => {
      await client.refetchQueries({ queryKey: [source], exact: true });
    });
    await screen.findByRole('button', { name: 'Retry figures' });
    expect(screen.queryByRole('button', { name: 'Export to Excel' })).toBeNull();
    expect(ranking.mock.calls).toEqual([[source], [full], [full], [source]]);
  } finally {
    unmount();
    client.clear();
    read.mockReset();
  }
});
