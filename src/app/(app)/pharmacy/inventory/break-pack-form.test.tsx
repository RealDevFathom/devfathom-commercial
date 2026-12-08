import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  BREAK_PACK_REFUSALS,
  BreakPackForm,
  breakPackRefusalText,
  type BreakPackFormProps,
} from './break-pack-form';

const { mutateAsync } = vi.hoisted(() => ({ mutateAsync: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/trpc', () => ({
  trpc: { pharmacyInventory: { breakPack: { useMutation: () => ({ mutateAsync }) } } },
}));

const position: BreakPackFormProps = {
  branchId: 'test-branch',
  inventoryLotId: 'test-lot',
  stockLocationId: 'test-location',
  medicineName: 'Synthetic medicine',
  batchNumber: 'TEST-1',
  locationName: 'Test shelf',
  sealedPacks: 4,
  looseUnits: 2,
  unitsPerPack: 10,
  onHandUnits: 42,
  expiresAt: null,
  observedAt: 0,
  unavailableReason: null,
};

describe('BreakPackForm keyboard disclosure', () => {
  it('keeps the trigger focused on open and returns to the exact row on Escape', () => {
    render(
      <>
        <section aria-label="First lot">
          <BreakPackForm {...position} />
        </section>
        <section aria-label="Second lot">
          <BreakPackForm {...position} inventoryLotId="test-lot-2" />
        </section>
      </>
    );
    const row = within(screen.getByRole('region', { name: 'Second lot' }));
    const trigger = row.getByRole('button', { name: 'Break pack' });
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const count = row.getByRole('spinbutton', { name: 'Sealed packs to open' });
    count.focus();
    fireEvent.keyDown(count, { key: 'Escape' });
    expect(count).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps focus in the flow on review and Back, then returns to the opener from review', () => {
    render(<BreakPackForm {...position} />);
    const trigger = screen.getByRole('button', { name: 'Break pack' });
    fireEvent.click(trigger);
    const review = () => screen.getByRole('button', { name: 'Review break' });
    review().focus();
    fireEvent.click(review());
    expect(screen.getByText(/Open 1 sealed packs/)).toHaveFocus();

    const back = screen.getByRole('button', { name: 'Back' });
    back.focus();
    fireEvent.click(back);
    expect(screen.getByRole('spinbutton', { name: 'Sealed packs to open' })).toHaveFocus();

    review().focus();
    fireEvent.click(review());
    const confirm = screen.getByRole('button', { name: 'Confirm break pack' });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(confirm).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('moves focus from Confirm to pending and then to the result message', async () => {
    for (const outcome of ['success', 'error', 'unknown']) {
      const request = Promise.withResolvers<unknown>();
      mutateAsync.mockReturnValueOnce(request.promise);
      const { unmount } = render(<BreakPackForm {...position} />);
      fireEvent.click(screen.getByRole('button', { name: 'Break pack' }));
      fireEvent.click(screen.getByRole('button', { name: 'Review break' }));
      expect(screen.getByText(/Open 1 sealed packs/)).toHaveFocus();
      const confirm = screen.getByRole('button', { name: 'Confirm break pack' });
      confirm.focus();
      fireEvent.click(confirm);

      const pending = screen.getByRole('status');
      expect(pending).toHaveTextContent('Recording pack break');
      expect(pending).toHaveFocus();
      expect(confirm).not.toBeInTheDocument();

      await act(async () => {
        if (outcome === 'success') {
          request.resolve({
            packsToBreak: 1,
            sealedPackDelta: -1,
            looseUnitDelta: 10,
            movement: { id: 'test-movement' },
          });
        } else if (outcome === 'error') {
          request.reject({ data: { code: 'BAD_REQUEST' } });
        } else {
          request.reject(new Error('Test network failure'));
        }
      });
      const result = screen.getByRole(outcome === 'success' ? 'status' : 'alert');
      expect(result).toHaveTextContent(
        outcome === 'success'
          ? 'Pack break recorded'
          : outcome === 'error'
            ? 'Pack break rejected'
            : 'Outcome unknown'
      );
      expect(result).toHaveFocus();
      unmount();
    }
  });
});

describe('BreakPackForm refusals', () => {
  const reasons = [
    'CROSS_BRANCH_REFERENCE',
    'NOT_FOUND',
    'INSUFFICIENT_STOCK',
    'INVALID_QUANTITY',
    'IDEMPOTENCY_CONFLICT',
  ];

  it.each(reasons)('says %s as one plain sentence', (reason) => {
    const sentence = BREAK_PACK_REFUSALS[reason]!;
    expect(sentence).toMatch(/^[A-Z].*\.$/);
    expect(sentence).not.toContain('_');
    expect(breakPackRefusalText(reason)).toBe(sentence);
  });

  it('shows the sentence and no reference line when the server refuses', async () => {
    mutateAsync.mockRejectedValueOnce(
      Object.assign(new Error('INSUFFICIENT_STOCK'), { data: { code: 'BAD_REQUEST' } })
    );
    render(<BreakPackForm {...position} />);
    fireEvent.click(screen.getByRole('button', { name: 'Break pack' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review break' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm break pack' }));
    });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('There are not enough sealed packs on this shelf to open.');
    expect(alert).not.toHaveTextContent('INSUFFICIENT_STOCK');
  });

  it('never prints the request key after an unknown outcome', async () => {
    mutateAsync.mockRejectedValueOnce(new Error('Test network failure'));
    render(<BreakPackForm {...position} />);
    fireEvent.click(screen.getByRole('button', { name: 'Break pack' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review break' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm break pack' }));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Outcome unknown');
    expect(screen.queryByText(/Reference:/)).not.toBeInTheDocument();
  });
});
