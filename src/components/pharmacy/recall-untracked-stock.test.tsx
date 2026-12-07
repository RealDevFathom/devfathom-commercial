import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/trpc', () => ({ trpc: {} }));

import { RecallUntrackedStockView, UNTRACKED_RECALL_DISCLAIMER } from './recall-untracked-stock';

type Row = NonNullable<Parameters<typeof RecallUntrackedStockView>[0]['rows']>[number];
const row = (over: Partial<Row> = {}): Row => ({
  medicineId: 'med-a',
  branchId: 'branch-1',
  branchName: 'Gulberg',
  stockLocationId: 'shelf-1',
  locationName: 'Counter shelf',
  onHandUnits: 20,
  lotCount: 1,
  recallNoticeId: 'recall-1',
  recallOpen: true,
  acknowledged: false,
  ...over,
});

const view = (props: Partial<Parameters<typeof RecallUntrackedStockView>[0]> = {}) => {
  const onAcknowledge = vi.fn(async () => undefined);
  const onRetry = vi.fn();
  render(
    <ul>
      <RecallUntrackedStockView
        title="Carapamin (Dopamine 200mg)"
        onRetry={onRetry}
        onAcknowledge={onAcknowledge}
        {...props}
      />
    </ul>
  );
  return { onAcknowledge, onRetry };
};

describe('recall untracked stock', () => {
  it('lists branch, shelf and quantity with the plain hand-check disclaimer', () => {
    view({
      rows: [
        row(),
        row({ stockLocationId: 'shelf-2', locationName: 'Back store', onHandUnits: 5 }),
        row({ branchId: 'branch-2', branchName: 'Johar', onHandUnits: 7 }),
      ],
    });
    expect(screen.getByText('Gulberg')).toBeInTheDocument();
    expect(screen.getByText('Johar')).toBeInTheDocument();
    expect(screen.getAllByText('Counter shelf')).toHaveLength(2);
    expect(screen.getByText('Back store')).toBeInTheDocument();
    expect(screen.getByText('20 units on hand')).toBeInTheDocument();
    expect(screen.getByText('5 units on hand')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(UNTRACKED_RECALL_DISCLAIMER);
    expect(UNTRACKED_RECALL_DISCLAIMER).toMatch(/cannot be matched to the recall automatically/);
    expect(UNTRACKED_RECALL_DISCLAIMER).toMatch(/by hand/);
  });

  it('is not all clear while a reached branch has not acknowledged', () => {
    view({ rows: [row(), row({ branchId: 'branch-2', branchName: 'Johar', acknowledged: true })] });
    expect(screen.getByRole('status')).toHaveTextContent('not all clear');
    expect(screen.getByRole('status')).toHaveTextContent('1 branch has');
    expect(screen.getByText('Check by hand')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Acknowledge/ })).toHaveLength(1);
    expect(screen.getByText('Branch acknowledged')).toBeInTheDocument();
  });

  it('records an acknowledgement for that branch only, nothing else', async () => {
    const { onAcknowledge } = view({ rows: [row()] });
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge Gulberg recall' }));
    await waitFor(() => expect(onAcknowledge).toHaveBeenCalledWith('branch-1'));
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/does not quarantine, block or move any stock/)).toBeInTheDocument();
  });

  it('shows checked once every branch has acknowledged', () => {
    view({ rows: [row({ acknowledged: true })] });
    expect(screen.getByText('Checked at every branch')).toBeInTheDocument();
    expect(screen.queryByText(/not all clear/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Acknowledge/ })).not.toBeInTheDocument();
  });

  it('offers no acknowledgement on a closed recall', () => {
    view({ rows: [row({ recallOpen: false })] });
    expect(screen.getByText('Recall closed')).toBeInTheDocument();
    // never green on a closed recall that still lists stock
    expect(screen.getByText('Recall closed').closest('[data-tone]')).toHaveAttribute(
      'data-tone',
      'neutral'
    );
    expect(screen.queryByRole('button', { name: /Acknowledge/ })).not.toBeInTheDocument();
  });

  it('says so when there is no untracked stock', () => {
    view({ rows: [] });
    expect(screen.getByText(/No untracked stock of this medicine/)).toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('never looks all clear while loading or on error', () => {
    const { onRetry } = view({ error: true });
    expect(screen.getByRole('alert')).toHaveTextContent('Do not treat it as all clear');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('shows a loading state and an acknowledgement error', () => {
    view({ loading: true });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
  });

  it('shows the server reason when an acknowledgement is refused', () => {
    view({ rows: [row()], ackError: 'Not allowed for this branch.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Not allowed for this branch.');
  });
});
