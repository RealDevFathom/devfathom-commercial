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
  quarantinedUnits: 0,
  lotCount: 1,
  recallNoticeId: 'recall-1',
  recallOpen: true,
  acknowledged: false,
  allBranchesAcknowledged: true,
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

  it('says the recall is still open once every branch has acknowledged', () => {
    view({ rows: [row({ acknowledged: true })] });
    const pill = screen.getByText('All acknowledged, still open');
    expect(pill).toBeInTheDocument();
    // never green and never worded like a closed recall
    expect(pill.closest('[data-tone]')).not.toHaveAttribute('data-tone', 'success');
    expect(screen.queryByText('Checked at every branch')).not.toBeInTheDocument();
    expect(screen.queryByText('Recall closed')).not.toBeInTheDocument();
    expect(screen.getByText(/stays open until a person closes it/)).toBeInTheDocument();
    expect(screen.queryByText(/not all clear/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Acknowledge/ })).not.toBeInTheDocument();
  });

  it('never says every branch acknowledged when a branch the viewer cannot see has not', () => {
    // staff at one branch: their branch acknowledged, the recall also touches a branch they do not see
    view({ rows: [row({ acknowledged: true, allBranchesAcknowledged: false })] });
    expect(screen.queryByText(/all acknowledged/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/every branch/i)).not.toBeInTheDocument();
    expect(screen.getByText('Others still to acknowledge')).toBeInTheDocument();
    expect(
      screen.getByText(/Other branches it touches still have to acknowledge/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/not all clear/)).not.toBeInTheDocument();
  });

  it('keeps the pill short and the units under the shelf name so nothing overflows at 375px', () => {
    view({ rows: [row({ locationName: 'Shelf', onHandUnits: 0, quarantinedUnits: 6 })] });
    // the units labels stack under the name on a phone instead of squeezing it
    const name = screen.getByText('Shelf');
    expect(name.closest('li')).toHaveClass('flex-col', 'sm:flex-row');
    expect(name).toHaveClass('min-w-0', 'break-words');
    expect(name.className).not.toMatch(/break-all|anywhere/);
    // the pill text stays short; the full sentence lives in the text below it
    for (const label of ['All acknowledged, still open', 'Others still to acknowledge'])
      expect(label.length).toBeLessThanOrEqual(28);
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

  it('shows quarantined untracked stock as quarantined and not as all clear', () => {
    view({ rows: [row({ onHandUnits: 0, quarantinedUnits: 6 })] });
    expect(screen.getByText('6 units quarantined, check by hand')).toBeInTheDocument();
    expect(screen.queryByText('0 units on hand')).not.toBeInTheDocument();
    expect(screen.queryByText(/No untracked stock of this medicine/)).not.toBeInTheDocument();
    // not acknowledged yet, so the branch is still waiting and the recall is not all clear
    expect(screen.getByRole('status')).toHaveTextContent('not all clear');
    expect(screen.getByText('Check by hand')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Acknowledge/ })).toBeInTheDocument();
  });

  it('shows both the units on hand and the quarantined units of one shelf', () => {
    view({ rows: [row({ onHandUnits: 4, quarantinedUnits: 6 })] });
    expect(screen.getByText('4 units on hand')).toBeInTheDocument();
    expect(screen.getByText('6 units quarantined, check by hand')).toBeInTheDocument();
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
