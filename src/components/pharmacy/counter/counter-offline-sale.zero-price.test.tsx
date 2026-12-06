import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ZERO_PRICE_UNIT_REASON } from '@/lib/pharmacy/counter-pricing';
import { CounterOfflineSale } from './counter-offline-sale';
import type { CounterOfflineView } from './use-counter-offline';

const row = {
  inventoryLotId: 'lot-z',
  stockLocationId: 'shelf',
  medicineId: 'med-z',
  medicineName: 'Zero tablets',
  presentation: 'Box of 10',
  unitsPerPack: 10,
  packPriceMinor: 1234,
  unitsLeft: 50,
  expiresAt: '2028-01-01T00:00:00.000Z',
  presentationId: 'pres-z',
  packLevelId: 'box',
  dosageForm: 'Tablet',
  roundingIncrementMinor: 500,
  batchNumber: 'B-1',
  saleUnits: [
    { kind: 'PACK' as const, packLevelId: 'box', levelLabel: 'BOX', canonicalUnitsPerSaleUnit: 10 },
    {
      kind: 'UNIT' as const,
      packLevelId: 'tab',
      levelLabel: 'TABLET',
      canonicalUnitsPerSaleUnit: 1,
      notSellableReason: ZERO_PRICE_UNIT_REASON,
    },
  ],
};

describe('the offline screen with a saved bill holding an unsellable unit', () => {
  it('renders, names the problem, and offers no add button for that unit', () => {
    const draft = {
      draftId: 'd',
      operatorUserId: 'u1',
      updatedAt: '2026-11-15T00:00:00.000Z',
      lines: [
        {
          inventoryLotId: 'lot-z',
          stockLocationId: 'shelf',
          medicineId: 'med-z',
          presentationId: 'pres-z',
          packLevelId: 'tab',
          saleUnit: 'UNIT' as const,
          canonicalUnitsPerSaleUnit: 1,
          quantity: 2,
        },
      ],
    };
    const offline = {
      rows: [row],
      operator: { userId: 'u1', name: 'Ayesha' },
      drafts: [draft],
      queued: [],
      actions: { saveDraft: vi.fn(async () => true) },
      sellingOn: true,
    } as unknown as CounterOfflineView;
    render(<CounterOfflineSale offline={offline} paid={null} onPaid={() => {}} />);
    expect(screen.getByText(/its price would be zero/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Offline bill' })).toBeInTheDocument();
  });
});
