import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BlockedBatches, type BlockedBatchRow, type BlockedBatchesProps } from './blocked-batches';

afterEach(cleanup);

const closedOnly: BlockedBatchRow = {
  batchId: 'batch_closed',
  medicineName: 'Synthetic tablets 500 mg',
  batchNumber: 'B-17',
  onHandUnits: 1240,
  recalls: [{ reference: 'RC-2026-04', open: false }],
  openRecalls: [],
};
const stillOpen: BlockedBatchRow = {
  batchId: 'batch_open',
  medicineName: 'Synthetic syrup',
  batchNumber: null,
  onHandUnits: 1,
  recalls: [
    { reference: 'RC-2026-09', open: true },
    { reference: 'RC-2026-04', open: false },
  ],
  openRecalls: [{ reference: 'RC-2026-09', open: true }],
};

function show(props: Partial<BlockedBatchesProps> = {}) {
  const action = vi.fn();
  render(
    <BlockedBatches
      action={action}
      blocked={[closedOnly, stillOpen]}
      branchId="branch_1"
      branchName="Main Street"
      canRelease
      released={[]}
      releasingBatchId={null}
      {...props}
    />
  );
  return action;
}

const item = (text: RegExp) => screen.getByText(text).closest('li') as HTMLElement;

describe('BlockedBatches', () => {
  it('lists each blocked batch with its quantity and the recalls that covered it', () => {
    show();
    const closed = item(/Synthetic tablets 500 mg · batch B-17/);
    expect(within(closed).getByText('1,240 units on hand at Main Street')).toBeTruthy();
    expect(within(closed).getByText(/“RC-2026-04” \(closed\)/)).toBeTruthy();
    const open = item(/Synthetic syrup/);
    expect(within(open).getByText('Batch not recorded', { exact: false })).toBeTruthy();
    expect(within(open).getByText('1 unit on hand at Main Street')).toBeTruthy();
    expect(within(open).getByText(/“RC-2026-09” \(still open\)/)).toBeTruthy();
  });

  it('offers Release batch only where no open recall covers the batch', () => {
    show();
    const link = within(item(/B-17/)).getByRole('link', { name: 'Release batch' });
    expect(link.getAttribute('href')).toBe(
      '/pharmacy/inventory?branch=branch_1&release=batch_closed#recalled-batches'
    );
    const open = item(/Synthetic syrup/);
    expect(within(open).queryByRole('link', { name: 'Release batch' })).toBeNull();
    expect(within(open).getByTestId('release-blocked').textContent).toBe(
      'Cannot be released yet: recall “RC-2026-09” is still open. Close it after reconciliation first.'
    );
  });

  it('explains a missing permission instead of offering the release', () => {
    show({ canRelease: false });
    const closed = item(/B-17/);
    expect(within(closed).queryByRole('link', { name: 'Release batch' })).toBeNull();
    expect(within(closed).getByTestId('release-blocked').textContent).toContain(
      'Only a pharmacist with the safety permission'
    );
  });

  it('never shows internal ids or raw timestamps', () => {
    show({
      releasingBatchId: 'batch_closed',
      released: [
        {
          batchId: 'batch_done',
          medicineName: 'Synthetic gel',
          batchNumber: 'G-1',
          releasedByName: 'Amna Khan',
          releasedAtLabel: '6 Dec 2026, 7:05 pm',
        },
      ],
    });
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/batch_(closed|open|done)/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(text).toContain('Synthetic gel · batch G-1 released by Amna Khan, 6 Dec 2026, 7:05 pm');
  });

  it('asks for confirmation with the medicine, batch, branch, quantity and a required reason', () => {
    const action = show({ releasingBatchId: 'batch_closed' });
    const form = screen.getByRole('form', { name: /Release Synthetic tablets 500 mg/ });
    const terms = within(form)
      .getAllByRole('term')
      .map((node) => node.textContent);
    const values = within(form)
      .getAllByRole('definition')
      .map((node) => node.textContent);
    expect(Object.fromEntries(terms.map((term, index) => [term, values[index]]))).toEqual({
      Medicine: 'Synthetic tablets 500 mg',
      Batch: 'Batch B-17',
      Branch: 'Main Street',
      'On hand': '1,240 units',
    });
    const reason = within(form).getByLabelText('Reason for release') as HTMLTextAreaElement;
    expect(reason.required).toBe(true);
    expect(reason.minLength).toBe(5);
    expect(reason.maxLength).toBe(500);
    expect((form.querySelector('input[name="action"]') as HTMLInputElement).value).toBe(
      'release-batch'
    );
    expect((form.querySelector('input[name="batchId"]') as HTMLInputElement).value).toBe(
      'batch_closed'
    );
    expect(within(form).getByRole('button', { name: 'Confirm release' })).toBeTruthy();
    expect(within(form).getByRole('link', { name: 'Cancel' }).getAttribute('href')).toBe(
      '/pharmacy/inventory?branch=branch_1#recalled-batches'
    );
    expect(action).not.toHaveBeenCalled();
  });

  it('does not open the confirmation for a batch an open recall still covers', () => {
    show({ releasingBatchId: 'batch_open' });
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.getByTestId('release-blocked')).toBeTruthy();
  });

  it('says so when no recalled batch is waiting', () => {
    show({ blocked: [] });
    expect(screen.getByText('No recalled batch is waiting at Main Street.')).toBeTruthy();
  });
});
