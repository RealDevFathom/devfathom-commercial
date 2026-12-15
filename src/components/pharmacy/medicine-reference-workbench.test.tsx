import { cleanup, fireEvent, render, screen, act, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  queryProposals: vi.fn(),
  proposals: {
    data: [] as
      | Array<{ id: string; payload: unknown; targetMedicine: null; catalogueMatch?: unknown }>
      | undefined,
    isPending: false,
    error: null as { message: string; data?: { code: string } } | null,
    refetch: vi.fn(),
  },
  candidates: { data: [] as unknown[], refetch: vi.fn() },
  confirm: vi.fn(),
  publish: vi.fn(),
  review: vi.fn(),
  invalidateProposals: vi.fn(),
  invalidateCandidates: vi.fn(),
  confirmError: null as { message: string } | null,
  onConfirmed: undefined as (() => Promise<void>) | undefined,
  onPublished: undefined as (() => Promise<void>) | undefined,
  runNow: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  approvalMode: { data: { required: true } as undefined | { required: boolean } },
  queueAccess: {
    data: undefined as undefined | { canDecide: boolean; ownerPinApproval: boolean },
    error: null as { message: string } | null,
    refetch: vi.fn(),
  },
  selfApproval: {
    data: undefined as undefined | { canSelfApprove: boolean; reviewers: string[] },
  },
}));
vi.mock('./medicine-pack-setup', () => ({ MedicinePackSetup: () => null }));
vi.mock('@/lib/browser-uuid', () => ({ browserUuid: () => 'file-batch' }));
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    approvalAuthenticator: { mode: { useQuery: () => mocks.approvalMode } },
    useUtils: () => ({
      pharmacyMedicine: {
        referenceConnectorProposals: { invalidate: mocks.invalidateProposals },
        referenceCandidates: { invalidate: mocks.invalidateCandidates },
      },
    }),
    pharmacyMedicine: {
      referenceCandidates: { useQuery: () => mocks.candidates },
      referenceConnectorProposals: { useQuery: mocks.queryProposals },
      catalogueQueueAccess: { useQuery: () => mocks.queueAccess },
      catalogueSelfApproval: {
        useQuery: (_input: undefined, options: { enabled: boolean }) =>
          options.enabled ? mocks.selfApproval : { data: undefined },
      },
      decideReferenceConnectorProposal: {
        useMutation: (options: { onSuccess: () => Promise<void> }) => {
          mocks.onConfirmed = options.onSuccess;
          return { mutateAsync: mocks.confirm, isPending: false, error: mocks.confirmError };
        },
      },
      runReferenceConnectorNow: {
        useMutation: () => ({ mutateAsync: mocks.runNow, isPending: false }),
      },
      recordReviewDecision: {
        useMutation: () => ({ mutateAsync: mocks.review, isPending: false }),
      },
      publishAssertions: {
        useMutation: (options: { onSuccess: () => Promise<void> }) => {
          mocks.onPublished = options.onSuccess;
          return { mutateAsync: mocks.publish, isPending: false };
        },
      },
    },
  },
}));
import { MedicineReferenceWorkbench } from './medicine-reference-workbench';

beforeEach(() => {
  vi.clearAllMocks();
  // DEV-961: these cases word the owner's own approval as a PIN, which applies while the owner has
  // the authenticator for approvals turned off; the code wording is covered on its own below.
  mocks.approvalMode.data = { required: false };
  mocks.proposals.data = [];
  mocks.proposals.isPending = false;
  mocks.proposals.error = null;
  mocks.queryProposals.mockReturnValue(mocks.proposals);
  mocks.candidates.data = [];
  mocks.confirmError = null;
  mocks.runNow.mockReset();
  mocks.confirm.mockReset();
  mocks.review.mockReset();
  mocks.publish.mockReset();
  mocks.queueAccess.data = { canDecide: true, ownerPinApproval: false };
  mocks.queueAccess.error = null;
  mocks.selfApproval.data = undefined;
});
afterEach(cleanup);
const proposal = {
  id: 'proposal',
  payload: { values: { productName: 'Synthetic OTC', strength: '500 mg' } },
  targetMedicine: null,
};

function expectProposalsUnavailable() {
  expect(mocks.queryProposals).toHaveBeenLastCalledWith(undefined, {
    enabled: false,
    retry: false,
  });
  const panel = within(screen.getByRole('region', { name: 'Connector proposals' }));
  expect(panel.queryByText('Synthetic OTC')).toBeNull();
  expect(panel.queryByRole('button', { name: 'Confirm reference proposal' })).toBeNull();
  expect(panel.queryByRole('button', { name: 'Retry proposals' })).toBeNull();
  expect(panel.queryByText(/Loading reference proposals|No reference proposals/)).toBeNull();
  return panel;
}

it('waits for access before reading connector proposals, even with cached rows', () => {
  mocks.queueAccess.data = undefined;
  mocks.proposals.data = [proposal];
  const view = render(<MedicineReferenceWorkbench health={[]} />);
  const panel = expectProposalsUnavailable();
  expect(panel.getByRole('status')).toHaveTextContent('Checking access to connector proposals');

  mocks.queueAccess.data = { canDecide: true, ownerPinApproval: false };
  view.rerender(<MedicineReferenceWorkbench health={[]} />);
  expect(mocks.queryProposals).toHaveBeenLastCalledWith(undefined, { enabled: true, retry: false });
  expect(screen.getByRole('button', { name: 'Confirm reference proposal' })).toBeEnabled();
});

it.each([
  { canDecide: false, ownerPinApproval: false },
  { canDecide: true, ownerPinApproval: true },
])('hides cached proposals without a review grant (owner PIN $ownerPinApproval)', (access) => {
  mocks.proposals.data = [proposal];
  const view = render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByRole('heading', { name: 'Synthetic OTC' })).toBeVisible();
  mocks.queueAccess.data = access;
  view.rerender(<MedicineReferenceWorkbench health={[]} />);
  const panel = expectProposalsUnavailable();
  expect(panel.getByRole('note')).toHaveTextContent(
    'needs the “Approve medicine catalog changes” permission granted to your role by name'
  );
  if (access.ownerPinApproval) expect(screen.getByLabelText(SOLO_PIN)).toBeVisible();
});

it('retries only the failed access check even with a cached grant and proposal', () => {
  mocks.queueAccess.error = { message: 'Access check unavailable' };
  mocks.proposals.data = [proposal];
  mocks.proposals.error = { message: 'Earlier proposal error' };
  render(<MedicineReferenceWorkbench health={[]} />);
  const panel = expectProposalsUnavailable();
  expect(panel.getByRole('alert')).toHaveTextContent('Could not check your permission');
  fireEvent.click(panel.getByRole('button', { name: 'Retry access check' }));
  expect(mocks.queueAccess.refetch).toHaveBeenCalledOnce();
  expect(mocks.proposals.refetch).not.toHaveBeenCalled();
});

it('confirms the exact proposed draft and refreshes its review queue without publishing it', async () => {
  mocks.proposals.data = [proposal];
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByRole('heading', { name: 'Synthetic OTC' })).toBeVisible();
  expect(screen.getByText('500 mg')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm reference proposal' }));
  expect(mocks.confirm).toHaveBeenCalledWith({ proposalId: 'proposal', decision: 'CONFIRM' });
  expect(mocks.publish).not.toHaveBeenCalled();
  await act(async () => {
    await mocks.onConfirmed?.();
  });
  expect(mocks.invalidateProposals).toHaveBeenCalledOnce();
  expect(mocks.invalidateCandidates).toHaveBeenCalledOnce();
});
it('shows the catalog medicine a DRAP row would update next to the proposal (DEV-683)', () => {
  mocks.proposals.data = [
    {
      id: 'proposal-drap',
      payload: {
        values: {
          productName: 'Synthamol',
          drapRegistrationNumber: 'SYN-0001',
          controlled: 'true',
        },
        source: { label: 'DRAP registry file' },
      },
      targetMedicine: null,
      catalogueMatch: {
        id: 'medicine-a',
        productName: 'Synthamol',
        strength: '500 mg',
        dosageForm: 'Tablet',
        drapRegistrationNumber: 'SYN-0001',
        rx: true,
        controlled: false,
      },
    },
  ];
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByText(/updates an existing medicine/)).toBeVisible();
  const match = screen.getByRole('region', { name: 'Catalog medicine this updates' });
  expect(within(match).getByText('Tablet')).toBeVisible();
  expect(within(match).getByText('500 mg')).toBeVisible();
  expect(within(match).getByText(/never lower it/)).toBeVisible();
});
it('keeps only the confirming proposal disabled while its command is pending', async () => {
  mocks.proposals.data = [
    proposal,
    {
      id: 'proposal-b',
      payload: { values: { productName: 'Second OTC' } },
      targetMedicine: null,
    },
  ];
  let settle: () => void = () => undefined;
  mocks.confirm.mockImplementationOnce(
    () => new Promise<void>((resolve) => (settle = () => resolve()))
  );
  render(<MedicineReferenceWorkbench health={[]} />);
  const [first, second] = screen.getAllByRole('button', { name: 'Confirm reference proposal' });
  fireEvent.click(first!);
  expect(await screen.findByRole('button', { name: 'Confirming…' })).toBeDisabled();
  expect(second).toBeEnabled();
  expect(screen.getAllByRole('button', { name: 'Confirm reference proposal' })).toHaveLength(1);
  fireEvent.click(second!);
  expect(mocks.confirm).toHaveBeenLastCalledWith({
    proposalId: 'proposal-b',
    decision: 'CONFIRM',
  });
  await act(async () => settle());
  expect(screen.queryByRole('button', { name: 'Confirming…' })).not.toBeInTheDocument();
});
it('names the empty and loading states', () => {
  const view = render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByText('No reference proposals await confirmation.')).toBeVisible();
  mocks.proposals.data = undefined;
  mocks.proposals.isPending = true;
  view.rerender(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByRole('status')).toHaveTextContent('Loading reference proposals');
});
it('announces permission errors and offers a query retry', () => {
  mocks.proposals.error = { message: 'Catalog approval permission is required.' };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Catalog approval permission is required.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry proposals' }));
  expect(mocks.proposals.refetch).toHaveBeenCalledOnce();
  expect(mocks.confirm).not.toHaveBeenCalled();
});
it('explains a missing catalogue-review grant instead of a generic denial', () => {
  mocks.proposals.data = [proposal];
  mocks.proposals.error = {
    message: 'You do not have permission for this action.',
    data: { code: 'FORBIDDEN' },
  };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByRole('alert')).toHaveTextContent(
    'needs the “Approve medicine catalog changes” permission granted to your role by name'
  );
  expect(screen.getByRole('alert')).not.toHaveTextContent('pharmacy:catalogue-review');
  expect(screen.getByRole('alert')).toHaveTextContent('pharmacy:* do not include it');
  expect(screen.queryByText('Synthetic OTC')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Confirm reference proposal' })).toBeNull();
});
it('preserves the proposal and announces a failed confirmation', () => {
  mocks.proposals.data = [proposal];
  mocks.confirmError = { message: 'Proposal already has a decision.' };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByRole('heading', { name: 'Synthetic OTC' })).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('Proposal already has a decision.');
});

function candidate(id: string, statuses: string[]) {
  return {
    id,
    productName: `Candidate ${id}`,
    provenance: statuses.map((status, index) => ({
      id: `${id}-assertion-${index}`,
      field: 'productName',
      status,
      assertedValue: { value: `Candidate ${id}`, batchId: 'batch', rowSourceKey: `row-${index}` },
    })),
  };
}

it('records review decisions per candidate and keeps other candidates usable', async () => {
  mocks.candidates.data = [candidate('a', ['UNREVIEWED']), candidate('b', ['UNREVIEWED'])];
  let settle: () => void = () => undefined;
  mocks.review.mockImplementationOnce(
    () => new Promise<void>((resolve) => (settle = () => resolve()))
  );
  render(<MedicineReferenceWorkbench health={[]} />);
  const [cardA, cardB] = screen.getAllByRole('article');
  fireEvent.click(within(cardA!).getByRole('button', { name: 'accept' }));
  expect(mocks.review).toHaveBeenCalledWith({
    duplicateKey: 'reference:a',
    action: 'ACCEPT',
    medicineIds: ['a'],
    payload: { assertionIds: ['a-assertion-0'] },
  });
  await waitFor(() =>
    expect(within(cardA!).getByRole('button', { name: 'reject' })).toBeDisabled()
  );
  for (const action of ['accept', 'reject', 'defer']) {
    expect(within(cardB!).getByRole('button', { name: action })).toBeEnabled();
  }
  fireEvent.click(within(cardB!).getByRole('button', { name: 'defer' }));
  expect(mocks.review).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: 'DEFER', medicineIds: ['b'] })
  );
  await act(async () => settle());
  expect(within(cardA!).getByRole('button', { name: 'reject' })).toBeEnabled();
});

it('invalidates the candidate cache after publication and explains the default receiving pack', async () => {
  mocks.candidates.data = [candidate('reviewed', ['ACCEPTED'])];
  render(<MedicineReferenceWorkbench health={[]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Publish assertions' }));
  expect(mocks.publish).toHaveBeenCalledWith({ assertionIds: ['reviewed-assertion-0'] });
  await act(async () => {
    await mocks.onPublished?.();
  });
  expect(mocks.invalidateCandidates).toHaveBeenCalledOnce();
  expect(mocks.candidates.refetch).not.toHaveBeenCalled();
  expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining('default pack'));
});

it('says why review and publish controls are unavailable', () => {
  mocks.candidates.data = [candidate('reviewed', ['ACCEPTED']), candidate('fresh', ['UNREVIEWED'])];
  render(<MedicineReferenceWorkbench health={[]} />);
  const [reviewed, fresh] = screen.getAllByRole('article');
  for (const action of ['accept', 'reject', 'defer']) {
    const button = within(reviewed!).getByRole('button', { name: action });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(
      expect.stringContaining('Every assertion on this candidate already has a review decision')
    );
  }
  expect(within(reviewed!).getByRole('button', { name: 'Publish assertions' })).toBeEnabled();
  const publish = within(fresh!).getByRole('button', { name: 'Publish assertions' });
  expect(publish).toBeDisabled();
  expect(publish).toHaveAccessibleDescription(
    'Publish becomes available after at least one assertion is accepted.'
  );
  expect(within(fresh!).getByRole('button', { name: 'accept' })).toBeEnabled();
});

it.each([
  {
    name: 'unreviewed non-saleable medicine',
    saleable: false,
    statuses: ['UNREVIEWED'],
    detail: 'Non-saleable until reviewed and completed',
    label: 'In review',
    tone: 'warning',
  },
  {
    name: 'reviewed medicine awaiting publication',
    saleable: false,
    statuses: ['ACCEPTED'],
    detail: 'Reviewed and awaiting publication',
    label: 'Reviewed',
    tone: 'info',
  },
  {
    name: 'corrected medicine awaiting publication',
    saleable: false,
    statuses: ['CORRECTED'],
    detail: 'Reviewed and awaiting publication',
    label: 'Reviewed',
    tone: 'info',
  },
  {
    name: 'partially reviewed non-saleable medicine',
    saleable: false,
    statuses: ['ACCEPTED', 'UNREVIEWED'],
    detail: 'Non-saleable until reviewed and completed',
    label: 'In review',
    tone: 'warning',
  },
  {
    name: 'saleable medicine',
    saleable: true,
    statuses: ['ACCEPTED'],
    detail: 'Reviewed and saleable',
    label: 'Saleable',
    tone: 'success',
  },
  {
    name: 'saleable medicine with a new unreviewed assertion',
    saleable: true,
    statuses: ['ACCEPTED', 'UNREVIEWED'],
    detail: 'Reviewed and saleable',
    label: 'Saleable',
    tone: 'success',
  },
])('derives the reference status for a $name', ({ saleable, statuses, detail, label, tone }) => {
  mocks.candidates.data = [{ ...candidate('medicine-1', statuses), saleable }];

  render(<MedicineReferenceWorkbench health={[]} />);

  expect(screen.getByText(`${detail} · medicine-1`)).toBeVisible();
  expect(screen.getByText(label).closest('[data-slot="status-pill"]')).toHaveAttribute(
    'data-tone',
    tone
  );
});

function referenceCsv(count: number) {
  const lines = ['productName,strength,dosageForm,pack'];
  for (let index = 0; index < count; index += 1) lines.push(`Medicine ${index},500 mg,Tablet,10`);
  return new File([lines.join('\n')], 'large.csv', { type: 'text/csv' });
}
const completed = {
  status: 'COMPLETED',
  noOp: false,
  proposalRows: 0,
  rowsApplied: 0,
  rowsRejected: 0,
  rowsSkipped: 0,
};
type RunInput = { batchId: string; rows: Array<{ batchId: string }> };
const sentBatchIds = () => mocks.runNow.mock.calls.map(([input]) => (input as RunInput).batchId);

async function chooseAndPreview(count: number) {
  render(<MedicineReferenceWorkbench health={[]} />);
  fireEvent.change(screen.getByLabelText('CSV or Excel workbook'), {
    target: { files: [referenceCsv(count)] },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Preview normalized rows' }));
  return screen.findByRole('button', { name: `Run ${count} rows now` });
}

it('uploads a 1,200-row file as three sequential parts of at most 500 rows', async () => {
  const pending: Array<(value: typeof completed) => void> = [];
  mocks.runNow.mockImplementation(
    () => new Promise((resolve) => pending.push(resolve as (value: typeof completed) => void))
  );
  fireEvent.click(await chooseAndPreview(1_200));

  for (let part = 1; part <= 3; part += 1) {
    await waitFor(() => expect(mocks.runNow).toHaveBeenCalledTimes(part));
    expect(screen.getByRole('status')).toHaveTextContent(`Uploading part ${part} of 3`);
    await act(async () => {
      await Promise.resolve();
    });
    // The next part is not sent until this one resolves.
    expect(mocks.runNow).toHaveBeenCalledTimes(part);
    await act(async () => pending[part - 1]!(completed));
  }

  expect(await screen.findByText('All 3 parts uploaded.')).toBeVisible();
  expect(mocks.runNow).toHaveBeenCalledTimes(3);
  expect(sentBatchIds()).toEqual(['file-batch-p01', 'file-batch-p02', 'file-batch-p03']);
  const inputs = mocks.runNow.mock.calls.map(([input]) => input as RunInput);
  expect(inputs.map((input) => input.rows.length)).toEqual([500, 500, 200]);
  for (const input of inputs) {
    expect(input.rows.every((row) => row.batchId === input.batchId)).toBe(true);
  }
});

it('stops at a failed part and resumes from it without resending earlier parts', async () => {
  mocks.runNow
    .mockResolvedValueOnce(completed)
    .mockRejectedValueOnce(new Error('Network unavailable'));
  fireEvent.click(await chooseAndPreview(1_200));

  const resume = await screen.findByRole('button', { name: 'Resume from part 2' });
  expect(screen.getByRole('alert')).toHaveTextContent('Part 2 of 3 failed: Network unavailable');
  expect(sentBatchIds()).toEqual(['file-batch-p01', 'file-batch-p02']);

  mocks.runNow.mockResolvedValue(completed);
  fireEvent.click(resume);

  expect(await screen.findByText('All 3 parts uploaded.')).toBeVisible();
  expect(sentBatchIds()).toEqual([
    'file-batch-p01',
    'file-batch-p02',
    'file-batch-p02',
    'file-batch-p03',
  ]);
  expect(screen.queryByRole('button', { name: /Resume from part/ })).not.toBeInTheDocument();
});

it('invalidates both review queues after an import so new proposals appear', async () => {
  mocks.runNow.mockResolvedValue(completed);
  fireEvent.click(await chooseAndPreview(3));
  await waitFor(() => expect(mocks.invalidateProposals).toHaveBeenCalledOnce());
  expect(mocks.invalidateCandidates).toHaveBeenCalledOnce();
});

it('rejects a file above 20,000 rows before any upload', async () => {
  render(<MedicineReferenceWorkbench health={[]} />);
  fireEvent.change(screen.getByLabelText('CSV or Excel workbook'), {
    target: { files: [referenceCsv(20_001)] },
  });
  await waitFor(() =>
    expect(mocks.toastError).toHaveBeenCalledWith(
      expect.stringContaining('A reference file is limited to 20,000 rows')
    )
  );
  expect(screen.queryByRole('button', { name: 'Preview normalized rows' })).not.toBeInTheDocument();
  expect(mocks.runNow).not.toHaveBeenCalled();
});

it('allows the upload controls to shrink within a narrow viewport', () => {
  render(<MedicineReferenceWorkbench health={[]} />);
  const input = screen.getByLabelText('CSV or Excel workbook');
  const label = input.closest('label');
  expect(input).toHaveClass('min-w-0');
  expect(label).toHaveClass('min-w-0');
  expect(label?.parentElement).toHaveClass('grid-cols-[minmax(0,1fr)]');
});

it('auto-maps an official DRAP export and sends it as regulator data for review', async () => {
  mocks.runNow.mockResolvedValue(completed);
  render(<MedicineReferenceWorkbench health={[]} />);
  fireEvent.click(screen.getByRole('radio', { name: 'Official DRAP registry file' }));
  expect(screen.getByText(/Nothing is saved until a pharmacist confirms it/)).toBeVisible();
  const csv = [
    'Registration No,Brand Name,Strength,Dosage Form,Pack Size,Prescription Status',
    '012345,Amoxil,500 mg,Capsule,2 x 10,Prescription Only',
  ].join('\n');
  fireEvent.change(screen.getByLabelText('CSV or Excel workbook'), {
    target: { files: [new File([csv], 'drap.csv', { type: 'text/csv' })] },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Preview normalized rows' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Run 1 rows now' }));

  await waitFor(() => expect(mocks.runNow).toHaveBeenCalledOnce());
  const input = mocks.runNow.mock.calls[0]![0] as {
    connectorId: string;
    rows: Array<{
      rowSourceKey: string;
      values: Record<string, string>;
      assertions: Array<{ sourceType: string }>;
    }>;
  };
  expect(input.connectorId).toBe('drap-registry');
  expect(input.rows[0]).toMatchObject({
    rowSourceKey: 'drap-012345',
    values: { productName: 'Amoxil', strength: '500 mg', dosageForm: 'Capsule', rx: 'true' },
  });
  expect(input.rows[0]!.assertions.every((item) => item.sourceType === 'REGULATOR')).toBe(true);
});

it('names the source of each proposal', () => {
  mocks.proposals.data = [
    {
      ...proposal,
      payload: { ...proposal.payload, source: { label: 'DRAP registry file' } },
    },
  ];
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByText('Source: DRAP registry file')).toBeVisible();
});
it('DEV-852: names an imported candidate’s missing strength and registration in plain words', () => {
  const imported = candidate('legacy', ['ACCEPTED']);
  mocks.candidates.data = [
    {
      ...imported,
      provenance: imported.provenance.map((item) => ({ ...item, sourceType: 'IMPORT' })),
    },
    candidate('regulator', ['ACCEPTED']),
  ];
  render(<MedicineReferenceWorkbench health={[]} />);
  const [legacyCard, regulatorCard] = screen.getAllByRole('article');
  expect(legacyCard).toHaveTextContent('Strength not recorded · Registration number not recorded');
  expect(within(legacyCard!).queryByRole('alert')).not.toBeInTheDocument();
  expect(within(legacyCard!).getByRole('button', { name: 'Publish assertions' })).toBeEnabled();
  expect(regulatorCard).not.toHaveTextContent('not recorded');
});

const SOLO_PIN = 'Solo owner PIN for reference self-approval';

it('shows no PIN box to a member who cannot approve with their own PIN (DEV-1004)', () => {
  mocks.queueAccess.data = { canDecide: false, ownerPinApproval: false };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.queryByLabelText(SOLO_PIN)).toBeNull();
});

it('names who else can approve instead of a PIN box while another reviewer exists (DEV-1004)', () => {
  mocks.queueAccess.data = { canDecide: true, ownerPinApproval: false };
  mocks.selfApproval.data = { canSelfApprove: false, reviewers: ['Ayesha Khan', 'Bilal Ahmed'] };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.queryByLabelText(SOLO_PIN)).toBeNull();
  expect(screen.getByRole('note')).toHaveTextContent(
    'Rows you imported or edited yourself need another reviewer. Ask Ayesha Khan or Bilal Ahmed to approve this.'
  );
});

it('says when nobody else can approve yet (DEV-1004)', () => {
  mocks.queueAccess.data = { canDecide: true, ownerPinApproval: false };
  mocks.selfApproval.data = { canSelfApprove: false, reviewers: [] };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.queryByLabelText(SOLO_PIN)).toBeNull();
  expect(screen.getByRole('note')).toHaveTextContent(/Nobody else can approve it yet/);
});

it('shows the PIN box, with its reason, only when the owner may approve alone (DEV-1004)', () => {
  mocks.queueAccess.data = { canDecide: true, ownerPinApproval: false };
  mocks.selfApproval.data = { canSelfApprove: true, reviewers: [] };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByLabelText(SOLO_PIN)).toHaveAccessibleDescription(
    'Nobody else can review, so you approve the rows you imported or edited yourself with your own PIN.'
  );
  cleanup();
  mocks.queueAccess.data = { canDecide: true, ownerPinApproval: true };
  mocks.selfApproval.data = { canSelfApprove: false, reviewers: [] };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByLabelText(SOLO_PIN)).toHaveAccessibleDescription(
    'Nobody holds the catalog review permission, so you approve as the owner with your own PIN.'
  );
});

it('asks the solo owner for what their own approval takes in this organization (DEV-961)', () => {
  mocks.queueAccess.data = { canDecide: true, ownerPinApproval: false };
  mocks.selfApproval.data = { canSelfApprove: true, reviewers: [] };
  // On (the default for organizations): the current code from the owner's authenticator app.
  mocks.approvalMode.data = { required: true };
  const { unmount } = render(<MedicineReferenceWorkbench health={[]} />);
  const code = screen.getByLabelText('Your approval code for reference self-approval');
  expect(code).toHaveAttribute('type', 'password');
  expect(code).toHaveAccessibleDescription(
    'Nobody else can review, so you approve the rows you imported or edited yourself with the current 6-digit code from your authenticator app.'
  );
  expect(screen.queryByLabelText(SOLO_PIN)).toBeNull();
  unmount();
  // Off: the owner's permanent PIN.
  mocks.approvalMode.data = { required: false };
  render(<MedicineReferenceWorkbench health={[]} />);
  expect(screen.getByLabelText(SOLO_PIN)).toHaveAccessibleDescription(
    'Nobody else can review, so you approve the rows you imported or edited yourself with your own PIN.'
  );
  expect(screen.queryByLabelText('Your approval code for reference self-approval')).toBeNull();
});
