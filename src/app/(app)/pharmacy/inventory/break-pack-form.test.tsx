import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { BreakPackForm, type BreakPackFormProps } from './break-pack-form';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/trpc', () => ({
  trpc: { pharmacyInventory: { breakPack: { useMutation: () => ({ mutateAsync: vi.fn() }) } } },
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
});
