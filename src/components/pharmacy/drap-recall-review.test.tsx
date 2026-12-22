import { EntitlementsProvider } from '@/components/entitlements-provider';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const allowed = vi.hoisted(() => ({ value: true }));
vi.mock('@/lib/pharmacy/page-capability', () => ({
  pageCapabilityAllowed: async () => allowed.value,
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyInventory: {
      drapRecallQueue: { useQuery: () => ({ isLoading: true }) },
      drapRecallUntrackedStock: { useQuery: () => ({ isLoading: true }) },
      acknowledgeRecall: { useMutation: () => ({}) },
      confirmDrapRecall: { useMutation: () => ({}) },
      dismissDrapRecall: { useMutation: () => ({}) },
    },
  },
}));

import DrapRecallAlertsPage from '@/app/(app)/pharmacy/inventory/drap-recalls/page';

import { DrapRecallReviewView } from './drap-recall-review';

const alert = {
  registrationNumber: '060235',
  batchNumbers: ['26A059'],
  batchNumbersUnresolved: false,
  reason: '45. Recall Alert — Substandard',
  productName: 'Carapamin Injection 200mg',
  alertNumber: 'I/S/10-26-45',
  sourceUrl: 'https://www.dra.gov.pk/safety_info/product_recalls/recall_alerts/45/',
  documentUrl: 'https://www.dra.gov.pk/wp-content/uploads/2026/11/45.pdf',
  publishedAt: '2026-10-23T15:32:50+05:00',
};
const matched = {
  id: 'ingest-1',
  sourceReference: 'DRAP-WEB:I/S/10-26-45:1',
  adapter: 'DRAP_WEB',
  matchStatus: 'MATCHED' as const,
  reviewStatus: 'PENDING_REVIEW' as const,
  reviewNote: null,
  reviewedAt: null,
  recallNoticeId: null,
  createdAt: new Date('2026-11-15'),
  alert,
  medicine: {
    id: 'med-a',
    productName: 'Dopamine 200mg',
    brandName: 'Carapamin',
    drapRegistrationNumber: '060235',
  },
  candidateMedicines: [],
  batches: [{ id: 'batch-a', batchNumber: '26A059', availableUnits: 12 }],
  candidateBatches: [],
  untrackedStock: [],
  allBatches: false,
  batchesChanged: false,
  recallScope: 'BATCH' as const,
};
const unmatched = {
  ...matched,
  id: 'ingest-2',
  matchStatus: 'NO_MATCH' as const,
  medicine: null,
  batches: [],
  recallScope: null,
  alert: { ...alert, registrationNumber: '', productName: 'Mysoline 250mg' },
};
const handlers = () => ({
  onRetry: vi.fn(),
  onConfirm: vi.fn(async () => undefined),
  onDismiss: vi.fn(async () => undefined),
});

describe('DRAP recall review screen', () => {
  it('renders the route with one heading and an accessible loading state', async () => {
    allowed.value = true;
    render(await DrapRecallAlertsPage());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('DRAP recall alerts');
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
  });

  it('refuses at page level a person without the safety capability', async () => {
    allowed.value = false;
    render(await DrapRecallAlertsPage());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('DRAP recall alerts');
    expect(screen.getByRole('alert')).toHaveTextContent('pharmacy safety access');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    allowed.value = true;
  });

  it('lists a confirmed recall under recalls in progress', () => {
    render(
      <DrapRecallReviewView
        {...handlers()}
        data={{
          pending: [],
          decided: [{ ...matched, reviewStatus: 'CONFIRMED', recallNoticeId: 'recall-1' }],
        }}
      />
    );
    expect(screen.getByRole('heading', { name: 'Recalls in progress' })).toBeInTheDocument();
    expect(screen.getByText('Loading untracked stock…')).toBeInTheDocument();
  });

  it('renders error, permission and empty states', () => {
    const base = handlers();
    const { rerender } = render(<DrapRecallReviewView {...base} error />);
    expect(screen.getByRole('alert')).toHaveTextContent('No stock has been changed');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(base.onRetry).toHaveBeenCalled();
    rerender(<DrapRecallReviewView {...base} forbidden />);
    expect(screen.getByRole('alert')).toHaveTextContent('pharmacy safety access');
    rerender(<DrapRecallReviewView {...base} data={{ pending: [], decided: [] }} />);
    expect(screen.getByText(/No DRAP recall alerts are waiting/)).toBeInTheDocument();
  });

  it('shows the evidence and needs an explicit second step before quarantining', async () => {
    const base = handlers();
    render(<DrapRecallReviewView {...base} data={{ pending: [matched], decided: [] }} />);
    expect(screen.getByText('060235')).toBeInTheDocument();
    expect(screen.getByText('12 units available')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open DRAP PDF' })).toHaveAttribute(
      'href',
      alert.documentUrl
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review recall and quarantine' }));
    expect(base.onConfirm).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Note (optional)'), {
      target: { value: 'Shelf checked' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm recall and quarantine' }));
    await waitFor(() => expect(base.onConfirm).toHaveBeenCalledWith('ingest-1', 'Shelf checked'));
  });

  it('refreshes an all-batches review and announces newly matched batches', () => {
    const base = handlers();
    const item = {
      ...matched,
      allBatches: true,
      batchesChanged: true,
      recallScope: 'MEDICINE',
      alert: { ...alert, batchNumbers: [] },
      batches: [...matched.batches, { id: 'late', batchNumber: 'SYNTH-LATE', availableUnits: 5 }],
    };
    render(<DrapRecallReviewView {...base} pending data={{ pending: [item], decided: [] }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review recall and quarantine' }));
    expect(base.onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent('changed since this alert was drafted');
    expect(screen.getByText(/SYNTH-LATE/)).toBeVisible();
    expect(screen.getByText(/moves 17 available units/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Confirm recall and quarantine' })).toBeDisabled();
  });

  it('keeps each draft and its batch visible for manual review when registration is missing', () => {
    const base = handlers();
    const drafts = [
      { productName: 'Fexet 120 mg', batch: 'F26018' },
      { productName: 'Obradex 5 mL', batch: '603239' },
    ];
    const pending = drafts.map(({ productName, batch }, index) => ({
      ...unmatched,
      id: `draft-${index}`,
      sourceReference: `DRAP-WEB:I/S/10-26-45:${index + 1}`,
      alert: { ...unmatched.alert, productName, batchNumbers: [batch] },
    }));
    render(<DrapRecallReviewView {...base} data={{ pending, decided: [] }} />);

    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    drafts.forEach(({ productName, batch }, index) => {
      const row = within(rows[index]);
      expect(row.getByRole('heading', { name: productName })).toBeVisible();
      expect(row.getByText(batch)).toBeVisible();
      expect(row.getByText('Not named in the alert')).toBeVisible();
      expect(row.getByText('Matching skipped')).toBeVisible();
      expect(row.getByText(/no DRAP registration number/i)).toBeVisible();
      expect(row.getByText(/check the product and batch manually/i)).toBeVisible();
      expect(row.getByText(/manual recall from Inventory/i)).toBeVisible();
      expect(row.getByText('DRAP sources', { selector: 'dt' })).toBeInTheDocument();
      expect(row.getByRole('link', { name: 'Open DRAP alert page' })).toHaveAttribute(
        'href',
        alert.sourceUrl
      );
      expect(row.queryByText(/no catalog/i)).not.toBeInTheDocument();
      expect(row.queryByRole('button', { name: /quarantine/i })).not.toBeInTheDocument();
      expect(row.getByRole('button', { name: 'Dismiss alert' })).toBeEnabled();
    });
    expect(base.onConfirm).not.toHaveBeenCalled();
    expect(base.onDismiss).not.toHaveBeenCalled();
  });

  it('distinguishes a supplied registration number with no catalog match', () => {
    const item = { ...unmatched, alert: { ...unmatched.alert, registrationNumber: '090123' } };
    render(<DrapRecallReviewView {...handlers()} data={{ pending: [item], decided: [] }} />);
    expect(screen.getByText('090123')).toBeVisible();
    expect(screen.getByText('No catalog match')).toBeVisible();
    expect(
      screen.getByText(/No catalog medicine carries this DRAP registration number/)
    ).toBeVisible();
    expect(screen.queryByText(/matching skipped/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /quarantine/i })).not.toBeInTheDocument();
  });

  it.each([
    { batchNumbers: ['SYN-17', 'SYN-23'], evidence: 'SYN-17, SYN-23' },
    { batchNumbers: [], evidence: 'None named' },
  ])('shows the known medicine when no batch matches ($evidence)', ({ batchNumbers, evidence }) => {
    const base = handlers();
    const item = {
      ...unmatched,
      alert: { ...alert, batchNumbers },
      medicine: matched.medicine,
    };
    render(<DrapRecallReviewView {...base} data={{ pending: [item], decided: [] }} />);

    expect(screen.getByText('060235')).toBeVisible();
    expect(screen.getByText(evidence)).toBeVisible();
    expect(screen.getByText('No matching batch')).toBeVisible();
    expect(
      screen.getByText(/registration number matched Carapamin \(Dopamine 200mg\)/i)
    ).toHaveTextContent(/when this alert was drafted, but no batch records matched/i);
    expect(screen.getByText(/check the product and batch manually/i)).toBeVisible();
    expect(screen.getByText(/manual recall from Inventory/i)).toBeVisible();
    expect(
      screen.queryByText(/no catalog|matching skipped|add its registration|out of stock/i)
    ).toBeNull();
    expect(screen.queryByRole('button', { name: /quarantine/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));
    expect(screen.getByRole('button', { name: 'Dismiss alert' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(base.onConfirm).not.toHaveBeenCalled();
    expect(base.onDismiss).not.toHaveBeenCalled();
  });

  it('offers no confirm for an unmatched alert and requires a dismissal reason', async () => {
    const base = handlers();
    render(<DrapRecallReviewView {...base} data={{ pending: [unmatched], decided: [] }} />);
    expect(screen.getByText('Not named in the alert')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Review recall and quarantine' })
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));
    const submit = screen.getByRole('button', { name: 'Dismiss alert' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason for dismissing'), {
      target: { value: 'Not stocked' },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(base.onDismiss).toHaveBeenCalledWith('ingest-2', 'Not stocked'));
  });

  it('explains an alert whose batches could not be read and offers no confirm', () => {
    render(
      <DrapRecallReviewView
        {...handlers()}
        data={{
          pending: [
            {
              ...unmatched,
              matchStatus: 'AMBIGUOUS',
              alert: { ...unmatched.alert, batchNumbers: [], batchNumbersUnresolved: true },
            },
          ],
          decided: [],
        }}
      />
    );
    expect(screen.getByText(/Named in the DRAP document but not read/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Review recall and quarantine' })
    ).not.toBeInTheDocument();
  });

  it('lists recent decisions with a text label, not colour alone', () => {
    render(
      <DrapRecallReviewView
        {...handlers()}
        data={{
          pending: [],
          decided: [
            {
              ...matched,
              reviewStatus: 'CONFIRMED',
              reviewedAt: new Date('2026-11-15T10:00:00Z'),
              recallNoticeId: 'recall-1',
            },
          ],
        }}
      />
    );
    expect(screen.getByRole('region', { name: 'Recent DRAP recall decisions' })).toHaveTextContent(
      'Recall confirmed'
    );
  });
});

it('shows a decision made at 00:30 on its Karachi calendar date', () => {
  render(
    <EntitlementsProvider value={{ timeZone: 'Asia/Karachi' } as never}>
      <DrapRecallReviewView
        {...handlers()}
        data={{
          pending: [],
          decided: [
            {
              ...matched,
              reviewStatus: 'CONFIRMED',
              reviewedAt: new Date('2026-11-02T00:30:00+05:00'),
              recallNoticeId: 'recall-1',
            },
          ],
        }}
      />
    </EntitlementsProvider>
  );
  expect(screen.getByRole('region', { name: 'Recent DRAP recall decisions' })).toHaveTextContent(
    '2026-11-02'
  );
});

describe('UR1 untracked stock on a recall alert', () => {
  const untrackedStock = [
    {
      medicineId: 'med-a',
      branchId: 'branch-1',
      branchName: 'Gulberg',
      stockLocationId: 'shelf-1',
      locationName: 'Counter shelf',
      onHandUnits: 20,
      quarantinedUnits: 0,
      lotCount: 1,
    },
  ];

  it('says untracked stock exists with its branch and shelf, and changes nothing', () => {
    const base = handlers();
    render(
      <DrapRecallReviewView
        {...base}
        data={{ pending: [{ ...matched, untrackedStock }], decided: [] }}
      />
    );
    expect(screen.getByRole('note')).toHaveTextContent('Untracked stock of this medicine exists');
    expect(screen.getByRole('note')).toHaveTextContent('Gulberg · Counter shelf');
    expect(screen.getByRole('note')).toHaveTextContent('20 units on hand');
    // the batch match and its units are reported on their own, untouched
    expect(screen.getByText('12 units available')).toBeInTheDocument();
    expect(base.onConfirm).not.toHaveBeenCalled();
  });

  it('shows it for an unmatched alert too, and nothing when there is none', () => {
    const { rerender } = render(
      <DrapRecallReviewView
        {...handlers()}
        data={{ pending: [{ ...unmatched, untrackedStock }], decided: [] }}
      />
    );
    expect(screen.getByRole('note')).toBeInTheDocument();
    rerender(<DrapRecallReviewView {...handlers()} data={{ pending: [unmatched], decided: [] }} />);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});
