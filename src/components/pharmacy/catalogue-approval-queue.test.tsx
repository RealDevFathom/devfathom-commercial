import { selectFieldControl } from '@/lib/testing/select-field';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
type DecisionSuccess = (
  result?: { id: string; status: string; staleEdits: number },
  input?: unknown,
  operation?: string
) => Promise<void>;
const m = vi.hoisted(() => ({
  queue: {
    data: [] as unknown[],
    isPending: false,
    refetch: vi.fn(),
    error: null as null | { message: string },
  },
  search: {
    data: [] as { id: string; productName: string; wholePackOnly: boolean; updatedAt: Date }[],
    isFetching: false,
    error: null,
  },
  access: {
    isPending: false,
    isFetching: false,
    refetch: vi.fn(),
    error: null as null | { message: string },
    data: { canEdit: true, canDecide: true, ownerPinApproval: false, isOwner: false } as
      | undefined
      | { canEdit: boolean; canDecide: boolean; ownerPinApproval: boolean; isOwner: boolean },
  },
  queueOptions: undefined as undefined | { enabled?: boolean; retry?: boolean },
  selfApproval: {
    data: { canSelfApprove: false, reviewers: [] as string[] } as
      undefined | { canSelfApprove: boolean; reviewers: string[] },
    error: null as null | { message: string },
  },
  selfApprovalOptions: undefined as undefined | { enabled?: boolean },
  approvalMode: { data: { required: false } as undefined | { required: boolean } },
  invalidateSelfApproval: vi.fn(),
  decide: {
    mutate: vi.fn(),
    isPending: false,
    variables: { editId: 'edit' },
    error: null as null | { message: string },
  },
  propose: { mutate: vi.fn(), isPending: false, error: null, isSuccess: false },
  onProposed: undefined as undefined | (() => Promise<void>),
  invalidateSearch: vi.fn(),
  onSuccess: undefined as undefined | DecisionSuccess,
  onError: undefined as undefined | (() => void),
  invalidate: vi.fn(),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    approvalAuthenticator: { mode: { useQuery: () => m.approvalMode } },
    useUtils: () => ({
      pharmacyMedicine: {
        search: { invalidate: m.invalidateSearch },
        catalogueEdits: { invalidate: m.invalidate },
        catalogueSelfApproval: { invalidate: m.invalidateSelfApproval },
      },
    }),
    pharmacyMedicine: {
      catalogueEdits: {
        useQuery: (_input: undefined, options: { enabled?: boolean; retry?: boolean }) => {
          m.queueOptions = options;
          return m.queue;
        },
      },
      catalogueQueueAccess: { useQuery: () => m.access },
      catalogueSelfApproval: {
        useQuery: (_input: undefined, options: { enabled?: boolean }) => {
          m.selfApprovalOptions = options;
          return m.selfApproval;
        },
      },
      search: { useQuery: () => m.search },
      decideCatalogueEdit: {
        useMutation: (options: { onSuccess: DecisionSuccess; onError: () => void }) => {
          m.onSuccess = options.onSuccess;
          m.onError = options.onError;
          return m.decide;
        },
      },
      proposeCatalogueEdit: {
        useMutation: (options: { onSuccess: () => Promise<void> }) => {
          m.onProposed = options.onSuccess;
          return m.propose;
        },
      },
    },
  },
}));
import { CatalogueApprovalQueue } from './catalogue-approval-queue';
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  // DEV-961: these cases word the owner's own approval as a PIN, which applies while the owner has
  // the authenticator for approvals turned off; the code wording is covered on its own below.
  m.approvalMode.data = { required: false };
  m.queue.isPending = false;
  m.queue.error = null;
  m.search.data = [
    { id: 'medicine', productName: 'Fixture lotion', wholePackOnly: false, updatedAt: new Date(0) },
    { id: 'second', productName: 'Fixture tablets', wholePackOnly: true, updatedAt: new Date(0) },
  ];
  m.search.isFetching = false;
  m.propose.isPending = false;
  m.queueOptions = undefined;
  m.access.isPending = false;
  m.access.isFetching = false;
  m.access.error = null;
  m.decide.isPending = false;
  m.decide.error = null;
  m.selfApproval.data = { canSelfApprove: false, reviewers: [] };
  m.selfApproval.error = null;
  m.selfApprovalOptions = undefined;
  m.access.data = { canEdit: true, canDecide: true, ownerPinApproval: false, isOwner: false };
  m.queue.data = [
    {
      id: 'edit',
      medicineId: 'medicine',
      operation: 'UPDATE_MEDICINE',
      medicine: { productName: 'Fixture lotion' },
      editor: { name: 'Editor' },
      changes: { productName: 'Reviewed lotion' },
      targets: [],
    },
  ];
});
describe('DEV-19 catalog queue permissions', () => {
  it('hides the decision controls from an editor without the review permission and says why', () => {
    m.access.data = { canEdit: true, canDecide: false, ownerPinApproval: false, isOwner: false };
    render(<CatalogueApprovalQueue />);
    expect(m.queueOptions).toMatchObject({ enabled: true, retry: false });
    expect(screen.getByRole('heading', { name: 'Fixture lotion' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject edit' })).toBeNull();
    expect(screen.queryByLabelText('Solo owner PIN (for self-approval)')).toBeNull();
    expect(screen.getByRole('note')).toHaveTextContent('needs the catalog review permission');
    expect(screen.getByRole('button', { name: 'Submit edit for review' })).toBeVisible();
  });
  it('does not tell the owner to ask the owner when another member reviews', () => {
    m.access.data = { canEdit: true, canDecide: false, ownerPinApproval: false, isOwner: true };
    render(<CatalogueApprovalQueue />);
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent('Another member holds the catalog review permission');
    expect(note).not.toHaveTextContent('Ask the owner');
    expect(screen.queryByRole('button', { name: 'Approve edit' })).toBeNull();
  });
  it('lets a reviewer who cannot edit decide without offering the edit form', () => {
    m.access.data = { canEdit: false, canDecide: true, ownerPinApproval: false, isOwner: false };
    render(<CatalogueApprovalQueue />);
    expect(m.queueOptions).toMatchObject({ enabled: true });
    expect(screen.getByRole('button', { name: 'Approve edit' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reject edit' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Submit edit for review' })).toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
  });
  it('offers no controls until the permissions are known', () => {
    m.access.data = undefined;
    m.access.isPending = true;
    const view = render(<CatalogueApprovalQueue />);
    expect(m.queueOptions).toMatchObject({ enabled: false });
    expect(screen.getByRole('status')).toHaveTextContent('Checking catalog permission');
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit edit for review' })).toBeNull();
    m.access.isPending = false;
    view.rerender(<CatalogueApprovalQueue />);
    expect(m.queueOptions).toMatchObject({ enabled: false });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it.each([
    { canEdit: false, canDecide: false, ownerPinApproval: false, isOwner: false },
    { canEdit: false, canDecide: true, ownerPinApproval: true, isOwner: true },
  ])(
    'requires reviewer or editor access even when ownerPinApproval=$ownerPinApproval',
    (access) => {
      m.access.data = access;
      m.queue.isPending = true;
      render(<CatalogueApprovalQueue />);
      expect(m.queueOptions).toMatchObject({ enabled: false });
      expect(m.selfApprovalOptions).toMatchObject({ enabled: false });
      expect(screen.getByText(/Your role cannot open the catalog queue/)).toBeVisible();
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByRole('article')).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
    }
  );
  it('keeps focus during a background refresh but hides cached edits if access fails', () => {
    m.access.data = { canEdit: true, canDecide: true, ownerPinApproval: true, isOwner: true };
    const view = render(<CatalogueApprovalQueue />);
    expect(m.queueOptions).toMatchObject({ enabled: true });
    expect(screen.getByText('Reviewed lotion')).toBeVisible();
    const pin = screen.getByLabelText('Solo owner PIN (for self-approval)');
    pin.focus();
    m.access.isFetching = true;
    view.rerender(<CatalogueApprovalQueue />);
    expect(m.queueOptions).toMatchObject({ enabled: true });
    expect(pin).toHaveFocus();
    m.access.isFetching = false;
    m.access.error = { message: 'Cannot check catalog permission.' };
    view.rerender(<CatalogueApprovalQueue />);
    expect(m.queueOptions).toMatchObject({ enabled: false });
    expect(m.selfApprovalOptions).toMatchObject({ enabled: false });
    expect(screen.getByRole('alert')).toHaveTextContent('Cannot check catalog permission.');
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit edit for review' })).toBeNull();
    expect(screen.queryByLabelText('Solo owner PIN (for self-approval)')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(m.access.refetch).toHaveBeenCalledOnce();
    expect(m.queue.refetch).not.toHaveBeenCalled();
  });
});
describe('DEV-766 catalog approval queue', () => {
  it('shows the item, editor and proposed changes with a visible pending status', () => {
    render(<CatalogueApprovalQueue />);
    expect(screen.getByRole('heading', { name: 'Fixture lotion' })).toBeVisible();
    expect(screen.getByText('Submitted by Editor')).toBeVisible();
    expect(screen.getByText('Product name')).toBeVisible();
    expect(screen.getByText('Reviewed lotion')).toBeVisible();
    expect(screen.getByText('Pending review')).toBeVisible();
  });
  it('submits a selected item name for review without publishing it', () => {
    render(<CatalogueApprovalQueue />);
    expect(screen.getByRole('button', { name: 'Submit edit for review' })).toBeDisabled();
    fireEvent.change(
      selectFieldControl(
        screen.getByLabelText('Catalog item', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      ),
      {
        target: { value: 'medicine' },
      }
    );
    fireEvent.change(screen.getByLabelText('Proposed product name'), {
      target: { value: 'New name' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit edit for review' }));
    expect(m.propose.mutate).toHaveBeenCalledWith({
      medicineId: 'medicine',
      changes: { productName: 'New name' },
    });
    expect(m.decide.mutate).not.toHaveBeenCalled();
  });
  it('uses the freshly entered PIN for one decision and clears it after success', async () => {
    m.access.data = { canEdit: true, canDecide: true, ownerPinApproval: true, isOwner: true };
    render(<CatalogueApprovalQueue />);
    const pin = screen.getByLabelText('Solo owner PIN (for self-approval)');
    fireEvent.change(pin, { target: { value: '2468' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve edit' }));
    expect(m.decide.mutate).toHaveBeenCalledWith({
      editId: 'edit',
      decision: 'APPROVE',
      soloPin: '2468',
    });
    await act(async () => {
      await m.onSuccess?.();
    });
    expect(pin).toHaveValue('');
    expect(m.invalidate).toHaveBeenCalledOnce();
  });
  it('clears a refused PIN and disables duplicate decisions while pending', () => {
    m.access.data = { canEdit: true, canDecide: true, ownerPinApproval: true, isOwner: true };
    const view = render(<CatalogueApprovalQueue />);
    const pin = screen.getByLabelText('Solo owner PIN (for self-approval)');
    fireEvent.change(pin, { target: { value: '9999' } });
    act(() => {
      m.onError?.();
    });
    expect(pin).toHaveValue('');
    m.decide.isPending = true;
    view.rerender(<CatalogueApprovalQueue />);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject edit' })).toBeDisabled();
  });
  it('marks an edit made stale by another approval and refuses to approve it', () => {
    m.queue.data = [
      {
        id: 'stale-edit',
        operation: 'UPDATE_MEDICINE',
        medicine: { productName: 'Fixture lotion' },
        editor: { name: 'Editor' },
        changes: { productName: 'Older proposal' },
        stale: true,
        targets: [],
      },
    ];
    render(<CatalogueApprovalQueue />);
    expect(screen.getByText('Out of date')).toBeVisible();
    expect(screen.queryByText('Pending review')).not.toBeInTheDocument();
    expect(
      screen.getByText(/changed after the edit was submitted, so it can no longer be approved/)
    ).toBeVisible();
    const approve = screen.getByRole('button', { name: 'Approve edit' });
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(m.decide.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reject edit' }));
    expect(m.decide.mutate).toHaveBeenCalledWith({ editId: 'stale-edit', decision: 'REJECT' });
  });
  it('names the pack a barcode edit attaches to instead of hiding its id', () => {
    m.queue.data = [
      {
        id: 'barcode-edit',
        operation: 'setPackBarcode',
        medicine: { productName: 'Fixture tablets' },
        editor: { name: 'Editor' },
        changes: { json: { packLevelId: 'pack_strip', code: '5012345678900' } },
        stale: false,
        targets: [{ label: 'Pack', value: 'STRIP (10 per pack), 3 x 10 tablets' }],
      },
    ];
    render(<CatalogueApprovalQueue />);
    expect(screen.getByText('Attach pack barcode')).toBeVisible();
    expect(screen.getByText('Pack')).toBeVisible();
    expect(screen.getByText('STRIP (10 per pack), 3 x 10 tablets')).toBeVisible();
    expect(screen.getByText('5012345678900')).toBeVisible();
    expect(screen.queryByText('pack_strip')).not.toBeInTheDocument();
  });
  it('shows a queued pack price with its MRP, selling price and branch (DEV-923)', () => {
    m.queue.data = [
      {
        id: 'price-edit',
        operation: 'setPackPrice',
        medicine: { productName: 'Fixture tablets' },
        editor: { name: 'Editor' },
        changes: {
          json: { packLevelId: 'pack_strip', mrpMinor: 50000, sellingPriceMinor: null },
        },
        stale: false,
        targets: [
          { label: 'Pack', value: 'STRIP (10 per pack), 3 x 10 tablets' },
          { label: 'Applies to', value: 'All branches' },
        ],
      },
    ];
    render(<CatalogueApprovalQueue />);
    expect(screen.getByText('Set pack price')).toBeVisible();
    expect(screen.getByText('MRP')).toBeVisible();
    expect(screen.getByText('Rs 500.00')).toBeVisible();
    expect(screen.queryByText('50000')).not.toBeInTheDocument();
    expect(screen.getByText('Selling price')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/paisa/i);
    expect(screen.getByText('Sell at MRP')).toBeVisible();
    expect(screen.getByText('All branches')).toBeVisible();
    expect(screen.queryByText('pack_strip')).not.toBeInTheDocument();
  });
  it('shows both proposed warehouse temperature limits in degrees Celsius', () => {
    m.queue.data = [
      {
        id: 'temperature-edit',
        operation: 'UPDATE_MEDICINE',
        medicine: { productName: 'Cold chain test medicine' },
        editor: { name: 'Warehouse safety reviewer' },
        changes: { minimumStorageTemperatureC: -1.5, maximumStorageTemperatureC: 7 },
        stale: false,
        targets: [],
      },
    ];
    render(<CatalogueApprovalQueue />);
    expect(screen.getByText('Minimum storage temperature')).toBeVisible();
    expect(screen.getByText('-1.5 °C')).toBeVisible();
    expect(screen.getByText('Maximum storage temperature')).toBeVisible();
    expect(screen.getByText('7 °C')).toBeVisible();
    expect(document.getElementById('catalogue-edit-temperature-edit')).toHaveTextContent(
      'Pending review'
    );
  });
  it('shows every queued catalog price in rupees with two decimals, never paisa (DEV-722)', () => {
    m.queue.data = [
      {
        id: 'retail-edit',
        operation: 'UPDATE_MEDICINE',
        medicine: { productName: 'Fixture lotion' },
        editor: { name: 'Editor' },
        changes: { retailPriceMinor: 12550 },
        stale: false,
        targets: [],
      },
      {
        id: 'mrp-edit',
        operation: 'recordPrintedMrp',
        medicine: { productName: 'Fixture tablets' },
        editor: { name: 'Editor' },
        changes: { json: { printedMrpMinor: 5, roundingIncrementMinor: 100 } },
        stale: false,
        targets: [],
      },
      {
        id: 'sell-edit',
        operation: 'setPackPrice',
        medicine: { productName: 'Fixture syrup' },
        editor: { name: 'Editor' },
        changes: { json: { mrpMinor: 100000000, sellingPriceMinor: 99999 } },
        stale: false,
        targets: [],
      },
    ];
    render(<CatalogueApprovalQueue />);
    expect(screen.getByText('Retail price')).toBeVisible();
    expect(screen.getByText('Rs 125.50')).toBeVisible();
    expect(screen.getByText('Printed MRP')).toBeVisible();
    expect(screen.getByText('Rs 0.05')).toBeVisible();
    expect(screen.getByText('Rounding increment')).toBeVisible();
    expect(screen.getByText('Rs 1.00')).toBeVisible();
    expect(screen.getByText('Rs 1000000.00')).toBeVisible();
    expect(screen.getByText('Rs 999.99')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/paisa|12550|99999/i);
  });
  it('shows a bulk creation by file, count and upload time, never the file hash (DEV-912)', () => {
    m.queue.data = [
      {
        id: 'bulk-edit',
        operation: 'createStagedMedicines',
        medicine: { productName: 'New medicines from an imported file' },
        editor: { name: 'Editor' },
        changes: {
          json: {
            batchId: 'batch_1',
            fileName: 'abuzar-products.csv',
            uploadedAt: '2026-11-18T07:00:00.000Z',
            sourceSha256: 'a'.repeat(64),
            medicines: 18999,
          },
        },
        stale: false,
        targets: [],
      },
    ];
    render(<CatalogueApprovalQueue />);
    expect(screen.getByText('Create medicines from an imported file')).toBeVisible();
    expect(screen.getByText('abuzar-products.csv')).toBeVisible();
    expect(screen.getByText('18999')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Review proposed medicines' })).toBeVisible();
    expect(screen.getByText('Uploaded')).toBeVisible();
    expect(screen.queryByText('a'.repeat(64))).not.toBeInTheDocument();
    expect(screen.queryByText(/SHA/)).not.toBeInTheDocument();
    expect(screen.queryByText('batch_1')).not.toBeInTheDocument();
  });
  it('says how many other pending edits an approval made stale', async () => {
    render(<CatalogueApprovalQueue />);
    await act(async () => {
      await m.onSuccess?.({ id: 'edit', status: 'APPROVED', staleEdits: 2 });
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Edit approved. 2 other pending edits on this item are now out of date and must be rejected and resubmitted.'
    );
    await act(async () => {
      await m.onSuccess?.({ id: 'edit', status: 'APPROVED', staleEdits: 1 });
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Edit approved. 1 other pending edit on this item is now out of date'
    );
  });
  it('refreshes the queue after a refused decision so a stale edit is flagged', () => {
    render(<CatalogueApprovalQueue />);
    act(() => {
      m.onError?.();
    });
    expect(m.invalidate).toHaveBeenCalledOnce();
  });
  it('distinguishes loading, empty and permission-denied states', () => {
    const cached = m.queue.data;
    m.queue.data = [];
    m.queue.isPending = true;
    const view = render(<CatalogueApprovalQueue />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading catalog edits');
    expect(screen.queryByText('No catalog edits are awaiting review.')).not.toBeInTheDocument();
    m.queue.isPending = false;
    view.rerender(<CatalogueApprovalQueue />);
    expect(screen.getByText('No catalog edits are awaiting review.')).toBeVisible();
    m.queue.error = {
      message: 'Catalog administration permission required.',
    };
    m.queue.data = cached;
    view.rerender(<CatalogueApprovalQueue />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Catalog administration permission required.'
    );
    expect(screen.queryByText('No catalog edits are awaiting review.')).not.toBeInTheDocument();
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit edit for review' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(m.queue.refetch).toHaveBeenCalledOnce();
  });
});

describe('Counter pack rule proposals', () => {
  const submit = () => screen.getByRole('button', { name: 'Submit edit for review' });
  const picker = (name: string) => selectFieldControl(screen.getByRole('combobox', { name }));
  const chooseItem = (value: string) =>
    fireEvent.change(picker('Catalog item'), { target: { value } });
  const chooseRule = (value: string) =>
    fireEvent.change(picker('Proposed counter pack rule'), { target: { value } });

  it.each([
    {
      medicineId: 'medicine',
      current: 'Allow loose units when eligible',
      proposed: 'Whole packs only',
      wholePackOnly: true,
    },
    {
      medicineId: 'second',
      current: 'Whole packs only',
      proposed: 'Allow loose units when eligible',
      wholePackOnly: false,
    },
  ])(
    'requires an explicit change to $proposed and sends only that rule for review',
    async ({ medicineId, current, proposed, wholePackOnly }) => {
      const view = render(<CatalogueApprovalQueue />);
      chooseItem(medicineId);
      expect(screen.getByText(`Current counter pack rule: ${current}`)).toBeVisible();
      expect(picker('Proposed counter pack rule')).toHaveValue('');
      expect(submit()).toBeDisabled();
      chooseRule(String(wholePackOnly));
      fireEvent.click(submit());
      expect(m.propose.mutate).toHaveBeenCalledExactlyOnceWith({
        medicineId,
        changes: { wholePackOnly },
      });
      expect(m.decide.mutate).not.toHaveBeenCalled();
      await act(async () => {
        await m.onProposed?.();
      });
      expect(picker('Catalog item')).toHaveValue('');
      expect(submit()).toBeDisabled();
      m.queue.data = [
        {
          id: 'rule',
          operation: 'UPDATE_MEDICINE',
          medicineId,
          medicine: { productName: 'Fixture item' },
          editor: { name: 'Editor' },
          changes: { wholePackOnly },
          targets: [],
        },
      ];
      view.rerender(<CatalogueApprovalQueue />);
      expect(screen.getByText('Counter pack rule')).toBeVisible();
      expect(screen.getByText(proposed)).toBeVisible();
      chooseItem(medicineId);
      expect(picker('Proposed counter pack rule')).toHaveValue('');
      expect(picker('Proposed counter pack rule')).toBeDisabled();
      expect(screen.getByText(/pack rule change is already awaiting review/)).toBeVisible();
    }
  );

  it('clears both draft fields when the editor changes the item or the search', () => {
    render(<CatalogueApprovalQueue />);
    chooseItem('medicine');
    chooseRule('true');
    fireEvent.change(screen.getByLabelText('Proposed product name'), {
      target: { value: 'Different name' },
    });
    chooseItem('second');
    expect(screen.getByLabelText('Proposed product name')).toHaveValue('');
    expect(picker('Proposed counter pack rule')).toHaveValue('');
    expect(submit()).toBeDisabled();
    chooseRule('false');
    fireEvent.change(screen.getByLabelText('Find catalog item to edit'), {
      target: { value: 'Fixture' },
    });
    chooseItem('second');
    expect(picker('Proposed counter pack rule')).toHaveValue('');
    expect(submit()).toBeDisabled();
    expect(m.propose.mutate).not.toHaveBeenCalled();
  });

  it('blocks pending and stale form submissions and refreshes approved items', async () => {
    const view = render(<CatalogueApprovalQueue />);
    chooseItem('medicine');
    chooseRule('true');
    const button = submit();
    const form = button.closest('form')!;
    const blocked = () => {
      view.rerender(<CatalogueApprovalQueue />);
      expect(button).toBeDisabled();
      fireEvent.submit(form);
      expect(m.propose.mutate).not.toHaveBeenCalled();
    };
    m.propose.isPending = true;
    blocked();
    m.propose.isPending = false;
    m.search.isFetching = true;
    blocked();
    m.search.isFetching = false;
    m.decide.isPending = true;
    blocked();
    m.decide.isPending = false;
    await act(async () => {
      await m.onSuccess?.(
        { id: 'edit', status: 'APPROVED', staleEdits: 0 },
        undefined,
        'UPDATE_MEDICINE'
      );
    });
    expect(m.invalidateSearch).toHaveBeenCalledOnce();
    m.search.data = m.search.data.map((item) => ({ ...item, updatedAt: new Date(1) }));
    blocked();
    expect(screen.getByRole('alert')).toHaveTextContent('Choose the item again');
    chooseItem('medicine');
    expect(picker('Proposed counter pack rule')).toHaveValue('');
    expect(submit()).toBeDisabled();
  });
});

describe('DEV-976 who can approve an edit the approver submitted', () => {
  const ownEdits = [
    {
      id: 'own-edit',
      operation: 'UPDATE_MEDICINE',
      medicine: { productName: 'Fixture lotion' },
      editor: { name: 'Saad Owner' },
      changes: { productName: 'Reviewed lotion' },
      stale: false,
      ownEdit: true,
      targets: [],
    },
    {
      id: 'own-file',
      operation: 'createStagedMedicines',
      medicine: { productName: 'New medicines from an imported file' },
      editor: { name: 'Saad Owner' },
      changes: { json: { fileName: 'products.csv', medicines: 18933 } },
      stale: false,
      ownEdit: true,
      targets: [],
    },
    {
      id: 'own-controlled',
      operation: 'UPDATE_MEDICINE',
      medicine: { productName: 'Fixture tablets' },
      editor: { name: 'Saad Owner' },
      changes: { controlled: true },
      stale: false,
      ownEdit: true,
      targets: [],
    },
  ];
  const owner = { canEdit: true, canDecide: true, ownerPinApproval: false, isOwner: true };

  it.each(ownEdits)(
    'names who can approve $operation and offers no PIN box when another reviewer exists',
    (edit) => {
      m.access.data = owner;
      m.queue.data = [edit];
      m.selfApproval.data = { canSelfApprove: false, reviewers: ['Ayesha Khan', 'Bilal Ahmed'] };
      render(<CatalogueApprovalQueue />);
      expect(screen.getByRole('note')).toHaveTextContent(
        'You submitted this edit, so another reviewer must approve it. Ask Ayesha Khan or Bilal Ahmed to approve this.'
      );
      expect(screen.queryByLabelText('Solo owner PIN (for self-approval)')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Approve edit' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Reject edit' }));
      expect(m.decide.mutate).toHaveBeenCalledWith({ editId: edit.id, decision: 'REJECT' });
    }
  );

  it.each(ownEdits)(
    'offers the PIN box with its reason for $operation when the owner is the only reviewer',
    (edit) => {
      m.access.data = owner;
      m.queue.data = [edit];
      m.selfApproval.data = { canSelfApprove: true, reviewers: [] };
      render(<CatalogueApprovalQueue />);
      const pin = screen.getByLabelText('Solo owner PIN (for self-approval)');
      expect(pin).toHaveAccessibleDescription(
        'Nobody else can review, so you approve with your own PIN.'
      );
      expect(screen.queryByRole('note')).toBeNull();
      const approve = screen.getByRole('button', { name: 'Approve edit' });
      expect(approve).toBeDisabled();
      fireEvent.change(pin, { target: { value: '2468' } });
      fireEvent.click(approve);
      expect(m.decide.mutate).toHaveBeenCalledWith({
        editId: edit.id,
        decision: 'APPROVE',
        soloPin: '2468',
      });
    }
  );

  it('says nobody else can approve yet when no other member can', () => {
    m.access.data = owner;
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = { canSelfApprove: false, reviewers: [] };
    render(<CatalogueApprovalQueue />);
    expect(screen.getByRole('note')).toHaveTextContent(
      'Nobody else can approve it yet. Give another member the catalog review permission'
    );
    expect(screen.queryByLabelText('Solo owner PIN (for self-approval)')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve edit' })).toBeNull();
  });

  it('names at most five reviewers and counts the rest', () => {
    m.access.data = owner;
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = {
      canSelfApprove: false,
      reviewers: ['A One', 'B Two', 'C Three', 'D Four', 'E Five', 'F Six', 'G Seven'],
    };
    render(<CatalogueApprovalQueue />);
    expect(screen.getByRole('note')).toHaveTextContent(
      'Ask A One, B Two, C Three, D Four, E Five, or 2 other reviewers to approve this.'
    );
    expect(screen.getByRole('note')).not.toHaveTextContent('F Six');
  });

  it('lets a reviewer approve someone else’s edit without a PIN beside a blocked own edit', () => {
    m.access.data = { canEdit: true, canDecide: true, ownerPinApproval: false, isOwner: false };
    m.queue.data = [
      { ...ownEdits[0], id: 'other-edit', editor: { name: 'Editor' }, ownEdit: false },
      ownEdits[1],
    ];
    m.selfApproval.data = { canSelfApprove: false, reviewers: ['Ayesha Khan'] };
    render(<CatalogueApprovalQueue />);
    expect(screen.queryByLabelText('Solo owner PIN (for self-approval)')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Approve edit' })).toHaveLength(1);
    expect(screen.getByRole('note')).toHaveTextContent('Ask Ayesha Khan to approve this.');
    fireEvent.click(screen.getByRole('button', { name: 'Approve edit' }));
    expect(m.decide.mutate).toHaveBeenCalledWith({
      editId: 'other-edit',
      decision: 'APPROVE',
      soloPin: undefined,
    });
  });

  it('explains the owner PIN when nobody holds the review permission', () => {
    m.access.data = { canEdit: true, canDecide: true, ownerPinApproval: true, isOwner: true };
    render(<CatalogueApprovalQueue />);
    expect(screen.getByLabelText('Solo owner PIN (for self-approval)')).toHaveAccessibleDescription(
      'Nobody holds the catalog review permission, so you approve as the owner with your own PIN.'
    );
  });

  it('offers no approval on an own edit until the server says who can approve', () => {
    m.access.data = owner;
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = undefined;
    const view = render(<CatalogueApprovalQueue />);
    expect(screen.getByText('Checking who can approve this edit…')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve edit' })).toBeNull();
    expect(screen.queryByLabelText('Solo owner PIN (for self-approval)')).toBeNull();
    m.selfApproval.error = {
      message: 'Approving catalog edits needs the catalog review permission.',
    };
    view.rerender(<CatalogueApprovalQueue />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Approving catalog edits needs the catalog review permission.'
    );
    expect(screen.queryByRole('button', { name: 'Approve edit' })).toBeNull();
  });

  it('asks who can approve only for a member who decides the queue', () => {
    m.access.data = { canEdit: true, canDecide: false, ownerPinApproval: false, isOwner: false };
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = { canSelfApprove: false, reviewers: ['Ayesha Khan'] };
    render(<CatalogueApprovalQueue />);
    expect(m.selfApprovalOptions).toMatchObject({ enabled: false });
    expect(screen.queryByText(/Ayesha Khan/)).toBeNull();
  });

  it('re-asks who can approve after a refused decision', () => {
    m.access.data = owner;
    render(<CatalogueApprovalQueue />);
    act(() => {
      m.onError?.();
    });
    expect(m.invalidateSelfApproval).toHaveBeenCalledOnce();
  });

  it.each([
    ['a wrong PIN', 'Fresh owner PIN verification failed.'],
    ['a locked PIN', 'Your PIN is locked after too many wrong tries. Wait and try again.'],
    [
      'no PIN yet',
      'You have not set up your PIN yet. Create it in Settings, Your PIN, then try again.',
    ],
  ])('keeps the message for %s', (_case, message) => {
    m.access.data = owner;
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = { canSelfApprove: true, reviewers: [] };
    m.decide.error = { message };
    render(<CatalogueApprovalQueue />);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
  });
  it('links a refusal for a missing PIN to Your PIN', () => {
    m.access.data = owner;
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = { canSelfApprove: true, reviewers: [] };
    m.decide.error = {
      message: 'You have not set up your PIN yet. Create it in Settings, Your PIN, then try again.',
    };
    render(<CatalogueApprovalQueue />);
    expect(screen.getByRole('link', { name: 'Set up your PIN' })).toHaveAttribute(
      'href',
      '/pharmacy/settings/pin'
    );
  });

  it('asks for the current app code while the authenticator for approvals is on (DEV-961)', () => {
    m.approvalMode.data = { required: true };
    m.access.data = owner;
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = { canSelfApprove: true, reviewers: [] };
    render(<CatalogueApprovalQueue />);
    expect(
      screen.getByText(
        'Edits stay pending until a catalog reviewer approves them. A solo owner may approve with the current code from their authenticator app. Every approval is audited.'
      )
    ).toBeVisible();
    const code = screen.getByLabelText('Your approval code (for self-approval)');
    expect(code).toHaveAccessibleDescription(
      'Nobody else can review, so you approve with the current 6-digit code from your authenticator app.'
    );
    expect(screen.queryByLabelText('Solo owner PIN (for self-approval)')).toBeNull();
    fireEvent.change(code, { target: { value: '482913' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve edit' }));
    // The same field carries the code: the server's shared verifier decides what it accepts.
    expect(m.decide.mutate).toHaveBeenCalledWith({
      editId: 'own-edit',
      decision: 'APPROVE',
      soloPin: '482913',
    });
  });

  it('words the owner fallback with the app code while the setting is on (DEV-961)', () => {
    m.approvalMode.data = { required: true };
    m.access.data = { canEdit: true, canDecide: true, ownerPinApproval: true, isOwner: true };
    render(<CatalogueApprovalQueue />);
    expect(
      screen.getByLabelText('Your approval code (for self-approval)')
    ).toHaveAccessibleDescription(
      'Nobody holds the catalog review permission, so you approve as the owner with the current 6-digit code from your authenticator app.'
    );
  });

  it('asks for the code until the setting is read, since it is on by default (DEV-961)', () => {
    m.approvalMode.data = undefined;
    m.access.data = owner;
    m.queue.data = [ownEdits[0]];
    m.selfApproval.data = { canSelfApprove: true, reviewers: [] };
    render(<CatalogueApprovalQueue />);
    expect(screen.getByLabelText('Your approval code (for self-approval)')).toBeInTheDocument();
  });
});
