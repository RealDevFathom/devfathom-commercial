import '@testing-library/jest-dom/vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
const mocks = vi.hoisted(() => ({
  branches: vi.fn(),
  batches: vi.fn(),
  rows: vi.fn(),
  detail: vi.fn(),
  context: vi.fn(),
  creation: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/server/routers/pharmacy-staged-review', () => ({
  pharmacyStagedReviewRouter: {
    createCaller: vi.fn(() => ({
      pharmacyMedicine: {
        stagedBranches: mocks.branches,
        stagedBatches: mocks.batches,
        stagedRows: mocks.rows,
        stagedDetail: mocks.detail,
      },
    })),
  },
}));
vi.mock('@/server/routers/pharmacy-medicine', () => ({
  pharmacyMedicineRouter: {
    createCaller: vi.fn(() => ({ stagedMedicineCreation: mocks.creation })),
  },
}));
vi.mock('@/components/pharmacy/medicine-reference-workbench', () => ({
  MedicineReferenceWorkbench: () => <div>Existing workbench</div>,
}));
vi.mock('@/components/pharmacy/add-medicine-form', () => ({
  AddMedicineForm: () => <div>Add medicine form</div>,
}));
vi.mock('@/components/pharmacy/catalogue-approval-queue', () => ({
  CatalogueApprovalQueue: () => <div>Catalog approval queue</div>,
}));
import MedicinePage from '@/app/(app)/pharmacy/medicines/page';
import Page from '@/app/(app)/pharmacy/medicines/staged/page';
import Loading from '@/app/(app)/pharmacy/medicines/staged/loading';
import ErrorView from '@/app/(app)/pharmacy/medicines/staged/error';
import { stagedReference } from '@/lib/pharmacy/migration/staged-review';
import { pharmacyStagedReviewRouter } from '@/server/routers/pharmacy-staged-review';
import { pharmacyMedicineRouter } from '@/server/routers/pharmacy-medicine';
import type { StagedCreationState } from './staged-medicine-creation';

const initialCreation: StagedCreationState = {
  candidates: 1,
  done: 0,
  remaining: 1,
  notCreated: 0,
  request: null,
  canRequest: true,
  unnamed: 0,
  matchedEarlier: 0,
  barcodesNotAttached: 0,
  suppliersNotMatched: 0,
  reorderLevelsNotApplied: 0,
  aliasesNotAdded: 0,
};

function requestContext(organizationId: string) {
  return {
    session: { user: { role: 'ADMIN', organizationId } },
    db: {},
    entitlements: { organizationId },
    audit: { detail: {} },
  };
}

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.context.mockResolvedValue(requestContext('org_a'));
  mocks.creation.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  mocks.branches.mockResolvedValue([{ id: 'branch_a', name: 'Branch A' }]);
  mocks.batches.mockResolvedValue({ batches: [], total: 0 });
  mocks.rows.mockResolvedValue({
    candidateCount: 0,
    total: 0,
    page: 1,
    pageSize: 25,
    rows: [],
    exceptions: [],
  });
});
describe('staged medicine review UI', () => {
  it('shows staged review within the normal medicine catalog', async () => {
    render(await MedicinePage({}));
    expect(screen.getByRole('heading', { name: 'Medicine catalog', level: 1 })).toBeTruthy();
    expect(mocks.batches).toHaveBeenCalledWith({ branchId: 'branch_a', page: 1 });
    expect(screen.queryByText('Existing workbench')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Medicine reference connectors', { selector: 'summary' }));
    expect(await screen.findByText('Existing workbench')).toBeVisible();
    expect(screen.getByText('Catalog approval queue')).toBeVisible();
  });
  it('builds the request context once and starts explicit-selection loads concurrently', async () => {
    let releaseBranches: (value: unknown) => void = () => undefined;
    mocks.branches.mockReturnValue(new Promise((resolve) => (releaseBranches = resolve)));
    const pending = MedicinePage({
      searchParams: Promise.resolve({
        branchId: 'branch_a',
        sourceId: 'source_a',
        batchId: 'batch_a',
      }),
    });
    await vi.waitFor(() => expect(mocks.rows).toHaveBeenCalled());
    expect(mocks.batches).toHaveBeenCalled();
    releaseBranches([{ id: 'branch_a', name: 'Branch A' }]);
    render(await pending);
    expect(mocks.context).toHaveBeenCalledTimes(1);
  });
  it('defaults to an authorized branch and explains workflow states', async () => {
    render(await Page({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole('heading', { level: 1, name: 'Staged medicines' })).toBeTruthy();
    expect(
      screen.getByLabelText('Branch', {
        selector: ':not([data-select-field-native][aria-hidden="true"])',
      })
    ).toBeTruthy();
    expect(screen.getByText(/Batch, expiry and verified MRP gaps/)).toBeTruthy();
    expect(mocks.batches).toHaveBeenCalledWith({ branchId: 'branch_a', page: 1 });
    expect(mocks.creation).not.toHaveBeenCalled();
    expect(screen.queryByText('Create catalog medicines from this file')).toBeNull();
  });
  it.each([
    ['Branch', 'branchId', 'branch_a', 'Gulberg Counter and Dispensary'],
    ['Review filter', 'filter', 'all', 'Codes or barcodes not added'],
  ])('wraps %s choices and keeps one named GET value', async (label, name, value, option) => {
    mocks.branches.mockResolvedValue([
      { id: 'branch_a', name: 'Branch A' },
      { id: 'branch_b', name: 'Gulberg Counter and Dispensary' },
    ]);
    render(
      await Page({
        searchParams: Promise.resolve({
          branchId: 'branch_a',
          sourceId: 'source_a',
          batchId: 'batch_a',
        }),
      })
    );
    const trigger = screen.getByRole('combobox', { name: label });
    expect(trigger).toHaveClass('whitespace-normal', 'border-text-muted', 'dark:border-input');
    const form = trigger.closest('form')!;
    expect(form.method).toBe('get');
    expect(new FormData(form).getAll(name)).toEqual([value]);
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(await screen.findByRole('option', { name: option })).toHaveClass(
      '[&>:first-child]:whitespace-normal',
      '[&>:first-child]:wrap-anywhere'
    );
  });
  it('shows empty results and disables empty export', async () => {
    render(
      await Page({
        searchParams: Promise.resolve({
          branchId: 'branch_a',
          sourceId: 'source_a',
          batchId: 'batch_a',
          rowId: 'row_a',
        }),
      })
    );
    expect(screen.getByText(/No candidates match/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Export this page’s references' })).toBeDisabled();
  });
  it('renders preserved quantities as text and accessible detail/pagination links', async () => {
    const row = stagedReference(
      {
        id: 'row_a',
        sourceKey: 'key',
        rowNumber: 1,
        productName: '<script>Example</script>',
        packLabel: null,
        quantityCanonical: null,
        rawPayload: { QTY: '1.0000', PackQty: '1.000000', PackUnits: '1' },
        exceptions: [],
      },
      { id: 'source_a', contentHash: 'a'.repeat(64) },
      'batch_a'
    );
    mocks.detail.mockResolvedValue(row);
    mocks.rows.mockResolvedValue({
      candidateCount: 26,
      total: 26,
      page: 1,
      pageSize: 25,
      rows: [row],
      exceptions: [],
    });
    render(
      await Page({
        searchParams: Promise.resolve({
          branchId: 'branch_a',
          sourceId: 'source_a',
          batchId: 'batch_a',
          rowId: 'row_a',
        }),
      })
    );
    expect(screen.getByText('Source SHA256 recorded on row')).toBeTruthy();
    expect(screen.getByText('Unrecorded source checksum')).toBeTruthy();
    expect(screen.getByText('not recorded (staged as raw count)')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Open review items in this file' })).toBeTruthy();
    expect(screen.getAllByText('1.0000').length).toBeGreaterThan(0);
    expect(screen.getAllByText('1.000000').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: '<script>Example</script>' })).toHaveAttribute(
      'href',
      expect.stringContaining('rowId=row_a')
    );
    expect(document.querySelector('script')).toBeNull();
    expect(screen.getByRole('link', { name: 'Next' })).toHaveAttribute(
      'href',
      expect.stringContaining('page=2')
    );
    expect(screen.getAllByText('Staged — unverified').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not reviewed yet').length).toBeGreaterThan(0);
    expect(screen.getByText(/waiting for review/)).toBeTruthy();
    expect(screen.getByText(/done by a catalog editor or reviewer/)).toBeTruthy();
    expect(screen.queryByText(/use “Create medicines” below/)).toBeNull();
    expect(screen.queryByText(/not available on this screen yet/)).toBeNull();
    expect(screen.getByText('MRP (the sale price printed on the pack)')).toBeTruthy();
    expect(screen.getByText('Purchase price (the price you pay the distributor)')).toBeTruthy();
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toContain('Purchase price (from distributor)');
    expect(heads).toContain('MRP');
    expect(heads.join(' ')).not.toMatch(/Source|saleprice|purprice/i);
    const listCells = within(screen.getAllByRole('table')[0]!).getAllByRole('cell');
    expect(listCells.map((c) => c.textContent)).toContain('1');
    expect(within(screen.getAllByRole('table')[0]!).queryByText('1.0000')).toBeNull();
  });
  it('after creation says stock is not added yet, links to the stock import and hides the file hash', async () => {
    mocks.creation.mockResolvedValue({
      ...initialCreation,
      candidates: 3,
      done: 3,
      remaining: 0,
      request: { id: 'req', status: 'APPROVED' },
    });
    mocks.rows.mockResolvedValue({
      candidateCount: 3,
      total: 0,
      page: 1,
      pageSize: 25,
      rows: [],
      exceptions: [],
      batch: {
        source: { fileName: 'old.csv', contentHash: 'f'.repeat(64) },
        profilerVersion: 'profiler-9',
      },
    });
    const { container } = render(
      await Page({
        searchParams: Promise.resolve({
          branchId: 'branch_a',
          sourceId: 'source_a',
          batchId: 'batch_a',
        }),
      })
    );
    expect(screen.getByText(/3 medicines created; stock not added yet\./)).toBeTruthy();
    expect(mocks.rows).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toMatch(/cannot be sold/);
    const intro = screen.getByText(/3 medicines created; stock not added yet\./);
    expect(within(intro).getByRole('link', { name: 'Import opening stock' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory/import'
    );
    expect(container.textContent).not.toContain('f'.repeat(64));
    expect(container.textContent).not.toContain('profiler-9');
  });
  it('tells a catalog editor to create medicines and shows plain words, never raw codes', async () => {
    mocks.creation.mockResolvedValue(initialCreation);
    const row = stagedReference(
      {
        id: 'row_a',
        sourceKey: 'key',
        rowNumber: 1,
        productName: 'Example',
        packLabel: null,
        quantityCanonical: null,
        rawPayload: { QTY: '1', __review_flags: 'NORMALIZED_NAME_COLLISION_NO_MERGE' },
        exceptions: [
          { bucket: 'MISSING_BATCH', status: 'OPEN', severity: 'WARNING' },
          { bucket: 'MISSING_MRP', status: 'SIGNED_OFF', severity: 'BLOCKING' },
        ],
      },
      { id: 'source_a', contentHash: 'a'.repeat(64) },
      'batch_a'
    );
    mocks.detail.mockResolvedValue(row);
    mocks.rows.mockResolvedValue({
      candidateCount: 1,
      total: 1,
      page: 1,
      pageSize: 25,
      rows: [row],
      exceptions: [{ bucket: 'MISSING_BATCH', workflow: 'Opening stock', count: 1 }],
    });
    const { container } = render(
      await Page({
        searchParams: Promise.resolve({
          branchId: 'branch_a',
          sourceId: 'source_a',
          batchId: 'batch_a',
          rowId: 'row_a',
        }),
      })
    );
    expect(screen.getByText(/use “Create medicines” below/)).toBeTruthy();
    expect(screen.getByText(/before you create catalog medicines/)).toBeTruthy();
    expect(
      screen.getByText('Another medicine has almost the same name: kept separate')
    ).toBeTruthy();
    expect(screen.getByText(/Signed off · Needs your attention/)).toBeTruthy();
    expect(screen.getByText(/Open · Information only/)).toBeTruthy();
    const visible = container.textContent ?? '';
    for (const code of [
      'MISSING_BATCH',
      'MISSING_MRP',
      'NORMALIZED_NAME_COLLISION_NO_MERGE',
      'SIGNED_OFF',
      'BLOCKING',
      'WARNING',
    ])
      expect(visible).not.toContain(code);
    expect(visible).not.toMatch(/\bOPEN\b/);
  });
  it('renders permission denial without candidate content', async () => {
    mocks.branches.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    render(await Page({ searchParams: Promise.resolve({}) }));
    expect(
      screen.getByRole('heading', { name: 'You cannot open the staged medicine list' })
    ).toBeTruthy();
    expect(
      screen.getByText('You cannot open the staged medicine list. Ask the owner.')
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to the Counter' }).getAttribute('href')).toBe(
      '/pharmacy/counter'
    );
    expect(mocks.rows).not.toHaveBeenCalled();
  });
  it('provides loading status and retry error state', () => {
    render(<Loading />);
    expect(screen.getByRole('status')).toHaveTextContent('Reading');
    cleanup();
    render(<ErrorView unstable_retry={vi.fn()} />);
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('catalog creation reads', () => {
  const selection = { branchId: 'branch_a', sourceId: 'source_a', batchId: 'batch_a' };
  const firstPage = { filter: 'not-created', page: '1', query: '' };
  const list = () => screen.getByRole('list', { name: 'Rows that could not be created' });

  function progress(notCreated: number) {
    return {
      ...initialCreation,
      candidates: notCreated,
      notCreated,
      remaining: 0,
      request: { id: 'req', status: 'APPROVED' },
    };
  }

  function refusedPage(total: number, page = 1) {
    const source = { id: selection.sourceId, fileName: 'old.csv', contentHash: 'a'.repeat(64) };
    const offset = (page - 1) * 25;
    const rows = Array.from({ length: Math.min(25, total - offset) }, (_, index) => {
      const rowNumber = offset + index + 1;
      const row = {
        id: `row_${rowNumber}`,
        sourceKey: `key_${rowNumber}`,
        rowNumber,
        productName: `Medicine ${rowNumber}`,
        packLabel: null,
        quantityCanonical: null,
        rawPayload: {},
        exceptions: [],
      };
      return {
        ...stagedReference(row, source, selection.batchId),
        notCreatedReason: `The catalog refused value ${rowNumber}.`,
      };
    });
    return {
      batch: { id: selection.batchId, source },
      candidateCount: total,
      page,
      pageSize: 25,
      total,
      rows,
      exceptions: [],
    };
  }

  async function renderReview(route: typeof Page, params: typeof firstPage, org = 'org_a') {
    const ctx = requestContext(org);
    mocks.context.mockResolvedValue(ctx);
    const view = render(
      await route({ searchParams: Promise.resolve({ ...selection, ...params }) })
    );
    expect(mocks.context).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.creation).toHaveBeenCalledExactlyOnceWith({ batchId: selection.batchId });
    for (const caller of [
      vi.mocked(pharmacyStagedReviewRouter.createCaller),
      vi.mocked(pharmacyMedicineRouter.createCaller),
    ]) {
      expect(caller).toHaveBeenCalled();
      for (const [scope] of caller.mock.calls) {
        if (typeof scope === 'function') throw new Error('Expected the resolved request context');
        expect(scope.session).toBe(ctx.session);
        expect(scope.db).toBe(ctx.db);
        expect(scope.entitlements).toBe(ctx.entitlements);
      }
    }
    return view;
  }

  it.each([
    { name: 'medicine catalog', route: MedicinePage, query: '' },
    { name: 'staged review', route: Page, query: '  ' },
  ])('reuses the first unsearched refusal page in the $name', async ({ route, query }) => {
    mocks.creation.mockResolvedValue(progress(12));
    mocks.rows.mockResolvedValue(refusedPage(12));
    await renderReview(route, { ...firstPage, query });
    expect(mocks.rows).toHaveBeenCalledExactlyOnceWith({
      ...selection,
      filter: 'not-created',
      page: 1,
      query,
    });
    const items = within(list()).getAllByRole('listitem');
    expect(items).toHaveLength(10);
    items.forEach((item, index) => {
      const n = index + 1;
      expect(item).toHaveTextContent(`Row ${n}: Medicine ${n}`);
      expect(item).toHaveTextContent(`The catalog refused value ${n}.`);
    });
    expect(screen.getByText('Show all 12 rows that could not be created')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Medicine 12' })).toBeVisible();
  });

  it.each([
    { reason: 'another filter', route: MedicinePage, params: { filter: 'stock' }, total: 1 },
    { reason: 'a search', route: Page, params: { query: 'Medicine' }, total: 1 },
    { reason: 'a later page', route: Page, params: { page: '2' }, total: 26 },
    { reason: 'a changed count', route: MedicinePage, params: {}, total: 1, updatedTotal: 2 },
  ])(
    'reads the whole file’s first refusals separately for $reason',
    async ({ route, params, total, updatedTotal = total }) => {
      const search = { ...firstPage, ...params };
      const current = refusedPage(updatedTotal);
      current.rows[0].notCreatedReason = 'Fresh refusal from the first page.';
      mocks.creation.mockResolvedValue(progress(updatedTotal));
      mocks.rows
        .mockResolvedValueOnce(refusedPage(total, Number(search.page)))
        .mockResolvedValueOnce(current);
      await renderReview(route, search);
      expect(mocks.rows).toHaveBeenCalledTimes(2);
      expect(mocks.rows).toHaveBeenNthCalledWith(1, {
        ...selection,
        ...search,
        page: Number(search.page),
      });
      expect(mocks.rows).toHaveBeenNthCalledWith(2, {
        ...selection,
        filter: 'not-created',
        page: 1,
      });
      expect(list()).toHaveTextContent('Fresh refusal from the first page.');
    }
  );

  it('omits incomplete reasons when a fresh refusal list is denied', async () => {
    const partial = refusedPage(2);
    partial.rows[1].notCreatedReason = '';
    mocks.creation.mockResolvedValue(progress(2));
    mocks.rows
      .mockResolvedValueOnce(partial)
      .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
    await renderReview(Page, firstPage);
    expect(mocks.rows).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/2 rows could not be created/)).toBeVisible();
    expect(screen.queryByRole('list', { name: 'Rows that could not be created' })).toBeNull();
  });

  it('does not carry creation access or refusal rows across requests for the same selection', async () => {
    mocks.rows.mockResolvedValueOnce(refusedPage(1));
    mocks.creation.mockResolvedValueOnce(progress(1));
    const first = await renderReview(Page, firstPage);
    expect(list()).toHaveTextContent('Medicine 1');
    first.unmount();

    vi.clearAllMocks();
    await renderReview(Page, firstPage, 'org_b');
    expect(mocks.rows).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/No candidates match/)).toBeVisible();
    expect(screen.queryByText('Create catalog medicines from this file')).toBeNull();
    expect(screen.queryByText(/The catalog refused value/)).toBeNull();
  });
});
