import { selectFieldControl } from '@/lib/testing/select-field';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const defaultOptions = vi.hoisted(() => () => ({
  branches: [{ id: 'branch', name: 'Main branch' }],
  locations: [{ id: 'location', branchId: 'branch', name: 'Main store' }] as {
    id: string;
    branchId: string;
    name: string;
    isDefault?: boolean;
  }[],
}));
const mocks = vi.hoisted(() => ({
  options: {
    data: defaultOptions(),
    isPending: false,
    error: null as unknown,
    refetch: vi.fn(),
  },
  upload: { mutateAsync: vi.fn(), isPending: false },
  preview: { mutateAsync: vi.fn(), isPending: false },
  commit: { mutateAsync: vi.fn(), isPending: false },
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyOwnerImport: {
      options: { useQuery: () => mocks.options },
      upload: { useMutation: () => mocks.upload },
      preview: { useMutation: () => mocks.preview },
      commit: { useMutation: () => mocks.commit },
    },
  },
}));
import { OwnerImportWizard } from './owner-import-wizard';

const mapping = {
  sourceRef: 0,
  pack: 1,
  batch: 2,
  expiry: 3,
  mrp: 4,
  cost: 5,
  expected: 6,
  counted: 7,
  varianceNote: 8,
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.options.data = defaultOptions();
  mocks.options.error = null;
  mocks.options.isPending = false;
  mocks.upload.isPending = mocks.preview.isPending = mocks.commit.isPending = false;
  mocks.upload.mutateAsync.mockResolvedValue({
    headers: ['Source', 'Barcode', 'Batch', 'Expiry', 'MRP', 'Cost', 'Exported', 'Counted', 'Note'],
    sample: [['SRC', '00123', 'B1', '2099-06', '25', '1.25', '12', '10', 'Excluded damage']],
    rowCount: 1,
    mapping,
  });
  mocks.preview.mutateAsync.mockResolvedValue({
    previewHash: 'a'.repeat(64),
    canCommit: true,
    blockers: [],
    totalUnits: 10,
    totalValueMinor: '1250',
    lines: [
      {
        rowNumber: 2,
        sourceRef: 'SRC',
        packReference: '00123',
        medicineName: 'Test medicine',
        batchNumber: 'B1',
        expiryDate: '2099-06-30',
        expiryPrecision: 'MONTH',
        expectedUnits: 12,
        countedUnits: 10,
        currentUnits: 0,
        proposedUnits: 10,
        varianceUnits: -2,
        unitsPerPack: 10,
        printedMrpMinor: 2500,
        unitCostMinor: 125,
        varianceNote: 'Excluded damage',
        errors: [],
      },
    ],
  });
  mocks.commit.mutateAsync.mockResolvedValue({
    sessionId: 'opening_session',
    recallHolds: [{ sourceRef: 'SRC', reference: 'SYNTH-RECALL', units: 10 }],
    totalUnits: 10,
    totalValueMinor: '1250',
    replayed: false,
  });
});
afterEach(cleanup);

async function uploadAndPreview() {
  fireEvent.change(
    selectFieldControl(
      screen.getByLabelText('Branch', {
        selector: ':not([data-select-field-native][aria-hidden="true"])',
      })
    ),
    { target: { value: 'branch' } }
  );
  fireEvent.change(
    selectFieldControl(
      screen.getByLabelText('Stock location', {
        selector: ':not([data-select-field-native][aria-hidden="true"])',
      })
    ),
    { target: { value: 'location' } }
  );
  const file = new File(['A\n1'], 'stock.csv', { type: 'text/csv' });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new TextEncoder().encode('A\n1').buffer,
  });
  fireEvent.change(screen.getByLabelText('CSV or XLSX file'), { target: { files: [file] } });
  await screen.findByRole('button', { name: 'Preview changes' });
  fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
  await screen.findByRole('button', { name: 'Save opening stock' });
}

function choose(label: string) {
  return selectFieldControl(
    screen.getByLabelText(label, {
      selector: ':not([data-select-field-native][aria-hidden="true"])',
    })
  );
}

function twoBranches() {
  mocks.options.data.branches.push({ id: 'north & west', name: 'North' });
  mocks.options.data.locations.push(
    { id: 'another', branchId: 'north & west', name: 'Fridge' },
    { id: 'preferred', branchId: 'north & west', name: 'Shelf', isDefault: true }
  );
}

describe('opening stock destination', () => {
  it('starts on the only admitted branch and its only eligible location', () => {
    render(<OwnerImportWizard />);
    expect(choose('Branch')).toHaveValue('branch');
    expect(choose('Stock location')).toHaveValue('location');
  });

  it('requires an explicit branch when several are available, then uses only its own default', () => {
    twoBranches();
    render(<OwnerImportWizard />);
    expect(choose('Branch')).toHaveValue('');
    expect(choose('Stock location')).toBeDisabled();
    fireEvent.change(choose('Branch'), { target: { value: 'north & west' } });
    expect(choose('Stock location')).toHaveValue('preferred');
    fireEvent.change(choose('Branch'), { target: { value: 'branch' } });
    expect(choose('Stock location')).toHaveValue('location');
  });

  it('keeps the new branch default after choosing a shelf in the previous branch menu', async () => {
    twoBranches();
    mocks.options.data.locations.push({ id: 'second', branchId: 'branch', name: 'Shelf 2' });
    render(<OwnerImportWizard initialBranchId="branch" />);
    const select = async (name: string, optionName: string) => {
      const trigger = screen.getByRole('combobox', { name });
      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });
      const option = await screen.findByRole('option', { name: optionName });
      act(() => option.focus());
      fireEvent.keyDown(option, { key: 'Enter' });
      fireEvent.click(option, { detail: 0 });
      await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
    };
    await select('Stock location', 'Shelf 2');
    expect(choose('Stock location')).toHaveValue('second');
    await select('Branch', 'North');
    expect(choose('Branch')).toHaveValue('north & west');
    expect(choose('Stock location')).toHaveValue('preferred');
    expect(screen.getByRole('combobox', { name: 'Stock location' })).toHaveTextContent('Shelf');
  });

  it('honours a valid branch hint once after retry and preserves later edits on refresh', () => {
    twoBranches();
    mocks.options.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const view = render(<OwnerImportWizard initialBranchId="north & west" />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry setup' }));
    expect(mocks.options.refetch).toHaveBeenCalledOnce();
    mocks.options.error = null;
    view.rerender(<OwnerImportWizard initialBranchId="north & west" />);
    expect(choose('Branch')).toHaveValue('north & west');
    expect(choose('Stock location')).toHaveValue('preferred');
    expect(screen.getByRole('link', { name: 'Back to Inventory' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory?branch=north+%26+west'
    );
    fireEvent.change(choose('Stock location'), { target: { value: 'another' } });
    mocks.options.data = structuredClone(mocks.options.data);
    view.rerender(<OwnerImportWizard initialBranchId="north & west" />);
    expect(choose('Stock location')).toHaveValue('another');
  });

  it('does not fall back to a different branch for a stale hint or guess an ambiguous shelf', () => {
    mocks.options.data.locations.push({ id: 'second', branchId: 'branch', name: 'Shelf 2' });
    render(<OwnerImportWizard initialBranchId="outside" />);
    expect(choose('Branch')).toHaveValue('');
    expect(screen.getByRole('link', { name: 'Back to Inventory' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory'
    );
    fireEvent.change(choose('Branch'), { target: { value: 'branch' } });
    expect(choose('Stock location')).toHaveValue('');
  });

  it('discards confirmation when a shelf disappears, without dropping the uploaded file', async () => {
    const view = render(<OwnerImportWizard />);
    await uploadAndPreview();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'Save opening stock' })).toBeEnabled();
    mocks.options.data.locations = [
      { id: 'replacement', branchId: 'branch', name: 'Shelf 2', isDefault: true },
    ];
    view.rerender(<OwnerImportWizard />);
    expect(choose('Stock location')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Save opening stock' })).toBeNull();
    const preview = screen.getByRole('button', { name: 'Preview changes' });
    expect(preview).toBeDisabled();
    fireEvent.change(choose('Stock location'), { target: { value: 'replacement' } });
    fireEvent.click(preview);
    expect(await screen.findByRole('checkbox')).not.toBeChecked();
    expect(mocks.preview.mutateAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ stockLocationId: 'replacement', mapping })
    );
    expect(mocks.commit.mutateAsync).not.toHaveBeenCalled();
  });

  it('never substitutes a different branch when the chosen one has no eligible locations', () => {
    mocks.options.data.branches.push({ id: 'empty', name: 'New branch' });
    render(<OwnerImportWizard initialBranchId="empty" />);
    expect(choose('Branch')).toHaveValue('empty');
    expect(choose('Stock location')).toBeDisabled();
    expect(screen.getByText(/This branch has no stock location/)).toBeVisible();
  });

  it('ignores an in-flight preview after the selected shelf is withdrawn', async () => {
    const view = render(<OwnerImportWizard />);
    await uploadAndPreview();
    const original = await mocks.preview.mutateAsync.mock.results[0].value;
    let finish!: (result: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    mocks.preview.mutateAsync.mockReturnValueOnce(pending);
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    expect(mocks.preview.mutateAsync).toHaveBeenCalledTimes(2);
    mocks.options.data.locations = [{ id: 'replacement', branchId: 'branch', name: 'Shelf 2' }];
    view.rerender(<OwnerImportWizard />);
    await act(async () => {
      finish(original);
      await pending;
    });
    expect(choose('Stock location')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Save opening stock' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Preview changes' })).toBeDisabled();
  });

  it('does not reroute a reviewed file to the remaining branch after access changes', async () => {
    twoBranches();
    const view = render(<OwnerImportWizard />);
    await uploadAndPreview();
    fireEvent.click(screen.getByRole('checkbox'));
    mocks.options.data.branches.shift();
    mocks.options.data.locations.shift();
    view.rerender(<OwnerImportWizard />);
    expect(choose('Branch')).toHaveValue('');
    expect(choose('Stock location')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Preview changes' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save opening stock' })).toBeNull();
  });
});

describe('owner importer wizard', () => {
  it('requires review and confirmation before posting, and shows the receipt', async () => {
    render(<OwnerImportWizard />);
    await uploadAndPreview();
    expect(screen.getByText(/Test medicine/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save opening stock' })).toBeDisabled();
    expect(mocks.commit.mutateAsync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Save opening stock' }));
    await screen.findByText('Opening stock saved');
    expect(mocks.commit.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        branchId: 'branch',
        stockLocationId: 'location',
        confirmed: true,
        previewHash: 'a'.repeat(64),
        mapping,
      })
    );
    expect(screen.getByText(/10 single units added/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'View inventory' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory?branch=branch'
    );
    expect(
      screen.getByText(/SRC · 10 units quarantined at posting under recall SYNTH-RECALL/)
    ).toBeVisible();
  });
  it('invalidates the dry run and confirmation after a mapping edit', async () => {
    render(<OwnerImportWizard />);
    await uploadAndPreview();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(
      selectFieldControl(
        screen.getByLabelText('Cost per single unit (PKR) *', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      ),
      { target: { value: '4' } }
    );
    expect(screen.queryByRole('button', { name: 'Save opening stock' })).toBeNull();
    expect(mocks.commit.mutateAsync).not.toHaveBeenCalled();
  });
  it('keeps the file and mapping after a dry-run error', async () => {
    mocks.preview.mutateAsync.mockRejectedValueOnce(
      new Error('Map each required field to a different column.')
    );
    render(<OwnerImportWizard />);
    fireEvent.change(
      selectFieldControl(
        screen.getByLabelText('Branch', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      ),
      { target: { value: 'branch' } }
    );
    fireEvent.change(
      selectFieldControl(
        screen.getByLabelText('Stock location', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      ),
      { target: { value: 'location' } }
    );
    const file = new File(['A\n1'], 'stock.csv');
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new TextEncoder().encode('A\n1').buffer,
    });
    fireEvent.change(screen.getByLabelText('CSV or XLSX file'), { target: { files: [file] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview changes' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('different column'));
    expect(
      selectFieldControl(
        screen.getByLabelText('Cost per single unit (PKR) *', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      )
    ).toHaveValue('5');
    expect(screen.getByText(/stock.csv · 1 stock rows/)).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Review the column mapping or choose a corrected file, then preview the changes again.'
    );
    expect(screen.getByRole('link', { name: 'Review column mapping' })).toHaveAttribute(
      'href',
      '#import-mapping'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    await screen.findByRole('button', { name: 'Save opening stock' });
    expect(mocks.preview.mutateAsync).toHaveBeenCalledTimes(2);
    expect(mocks.preview.mutateAsync.mock.calls[1][0]).toEqual(
      mocks.preview.mutateAsync.mock.calls[0][0]
    );
  });
  it('shows permission denial without upload controls', () => {
    mocks.options.error = { data: { code: 'FORBIDDEN' } };
    render(<OwnerImportWizard />);
    expect(screen.getByText('Owner access required')).toBeVisible();
    expect(screen.queryByLabelText('CSV or XLSX file')).toBeNull();
  });
  it('shows a loading state before options arrive', () => {
    mocks.options.isPending = true;
    render(<OwnerImportWizard />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading your branches');
    expect(screen.queryByLabelText('CSV or XLSX file')).toBeNull();
  });
});

it('shows a cost-basis warning and still requires explicit review before a valid import', async () => {
  const preview = await mocks.preview.mutateAsync();
  preview.lines[0].warnings = [
    'Cost per tablet/unit is greater than or equal to MRP per tablet/unit. Check the unit basis.',
  ];
  mocks.preview.mutateAsync.mockResolvedValue(preview);
  render(<OwnerImportWizard />);
  await uploadAndPreview();
  expect(screen.getByText('Review cost warnings')).toBeVisible();
  expect(screen.getByText('Review cost basis')).toBeVisible();
  expect(screen.getByText(/Cost per tablet\/unit is greater/)).toBeVisible();
  const commit = screen.getByRole('button', { name: 'Save opening stock' });
  expect(commit).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  expect(commit).toBeEnabled();
  expect(mocks.commit.mutateAsync).not.toHaveBeenCalled();
});
it('shows rejected rows outside the valid-unit valuation and leaves commit disabled', async () => {
  const preview = await mocks.preview.mutateAsync();
  preview.canCommit = false;
  preview.lines.push({
    ...preview.lines[0],
    rowNumber: 3,
    sourceRef: 'INVALID',
    errors: ['Invalid pack'],
    countedUnits: 20,
  });
  mocks.preview.mutateAsync.mockResolvedValue(preview);
  render(<OwnerImportWizard />);
  await uploadAndPreview();
  expect(
    screen.getByText(/1 of 2 valid rows · 10 counted single units · PKR 12.50 opening stock value/)
  ).toBeVisible();
  expect(screen.getByText(/Rejected rows are excluded/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Save opening stock' })).toBeDisabled();
});

it('offers a corrected upload after an upload failure', async () => {
  mocks.upload.mutateAsync.mockRejectedValueOnce(new Error('The worksheet could not be read.'));
  render(<OwnerImportWizard />);
  const file = new File(['A\n1'], 'stock.csv');
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new TextEncoder().encode('A\n1').buffer,
  });
  fireEvent.change(screen.getByLabelText('CSV or XLSX file'), { target: { files: [file] } });
  await screen.findByRole('alert');
  expect(screen.getByRole('alert')).toHaveTextContent(
    'No inventory has changed. Check the file format against the CSV template, then choose the corrected file.'
  );
  expect(screen.getByRole('link', { name: 'Choose a corrected file' })).toHaveAttribute(
    'href',
    '#import-upload'
  );
  expect(screen.getByRole('link', { name: 'Download CSV template' })).toHaveAttribute('download');
  fireEvent.change(screen.getByLabelText('CSV or XLSX file'), { target: { files: [file] } });
  await screen.findByRole('button', { name: 'Preview changes' });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('tells staff on step 1 that a trading branch uses Goods in, and links it from the blocker', async () => {
  const preview = await mocks.preview.mutateAsync();
  preview.canCommit = false;
  preview.blockers = [
    'This branch has started trading, so an opening file can no longer be loaded.',
  ];
  mocks.preview.mutateAsync.mockResolvedValue(preview);
  render(<OwnerImportWizard />);
  const links = screen.getAllByRole('link', { name: 'Goods in' });
  expect(links[0]).toHaveAttribute('href', '/pharmacy/purchasing/receiving');
  await uploadAndPreview();
  expect(screen.getByRole('link', { name: 'Go to Goods in' })).toHaveAttribute(
    'href',
    '/pharmacy/purchasing/receiving'
  );
});
it('explains how to correct a blocked preview while keeping commit disabled', async () => {
  const preview = await mocks.preview.mutateAsync();
  preview.canCommit = false;
  preview.lines[0].errors = ['Invalid pack'];
  mocks.preview.mutateAsync.mockResolvedValue(preview);
  render(<OwnerImportWizard />);
  await uploadAndPreview();
  expect(
    screen.getByText(/Fix the listed errors in your source file or column mapping/)
  ).toBeVisible();
  expect(screen.getByRole('link', { name: 'Review column mapping' })).toHaveAttribute(
    'href',
    '#import-mapping'
  );
  expect(screen.getByRole('link', { name: 'Choose a corrected file' })).toHaveAttribute(
    'href',
    '#import-upload'
  );
  expect(screen.getByRole('button', { name: 'Save opening stock' })).toBeDisabled();
  expect(mocks.commit.mutateAsync).not.toHaveBeenCalled();
});

it('guides only failed pack matches to the catalog without navigating away or sharing row data', async () => {
  const preview = await mocks.preview.mutateAsync();
  const error =
    'Match exactly one published medicine pack with a valid current conversion, using its barcode or pack ID.';
  const line = { ...preview.lines[0], errors: [error] };
  preview.canCommit = false;
  preview.lines = [
    { ...line, rowNumber: 2, packReference: '', medicineName: null, unitsPerPack: null },
    { ...line, rowNumber: 3, packReference: 'BAD&code=?', medicineName: null, unitsPerPack: null },
    { ...line, rowNumber: 4, unitsPerPack: null },
    { ...line, rowNumber: 5 },
    {
      ...line,
      rowNumber: 6,
      errors: ['Explain the difference between the exported and physical counts.'],
    },
  ];
  mocks.preview.mutateAsync.mockResolvedValue(preview);
  render(<OwnerImportWizard />);
  await uploadAndPreview();

  const row = (n: number) => within(screen.getByRole('row', { name: new RegExp(`^${n} · SRC`) }));
  expect(row(2).getByText(/check the column mapping/i)).toBeVisible();
  expect(row(3).getByText(/Packs for receiving/)).toBeVisible();
  expect(row(3).getByText(/Add medicine/)).toBeVisible();
  expect(row(4).getByText(/single units in this pack/)).toBeVisible();
  expect(row(5).getByText(/published for sale/)).toBeVisible();
  for (const n of [2, 3, 4, 5]) {
    expect(row(n).getByText(error)).toBeVisible();
    const link = row(n).getByRole('link', { name: /Medicine catalog.*new tab/i });
    expect(link).toHaveAttribute('href', '/pharmacy/medicines');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  expect(row(6).getByText(/Explain the difference/)).toBeVisible();
  expect(row(6).queryByRole('link')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save opening stock' })).toBeDisabled();
  expect(mocks.commit.mutateAsync).not.toHaveBeenCalled();
});

it('keeps the reviewed input for a safe retry after a lost commit response', async () => {
  mocks.commit.mutateAsync.mockRejectedValueOnce(new Error('Connection lost.'));
  mocks.commit.mutateAsync.mockResolvedValueOnce({
    sessionId: 'opening_session',
    totalUnits: 10,
    totalValueMinor: '1250',
    replayed: true,
  });
  render(<OwnerImportWizard />);
  await uploadAndPreview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Save opening stock' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('alert')).toHaveTextContent(
    'If the connection failed, retry Save opening stock with the same reviewed file to recover its receipt safely.'
  );
  expect(screen.getByRole('alert')).not.toHaveTextContent('No inventory has changed');
  fireEvent.click(screen.getByRole('button', { name: 'Save opening stock' }));
  await screen.findByText('Already saved · receipt recovered');
  expect(mocks.commit.mutateAsync).toHaveBeenCalledTimes(2);
  expect(mocks.commit.mutateAsync.mock.calls[1][0]).toEqual(
    mocks.commit.mutateAsync.mock.calls[0][0]
  );
});
