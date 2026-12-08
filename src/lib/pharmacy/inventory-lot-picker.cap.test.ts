import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { LOT_PICKER_RESULT_CAP } from '@/components/pharmacy/inventory/lot-picker';
import { INVENTORY_PICKER_LIMIT } from './inventory-lot-picker';

describe('lot picker result cap', () => {
  it('is the number of matches the server returns for one search', () => {
    expect(LOT_PICKER_RESULT_CAP).toBe(INVENTORY_PICKER_LIMIT);
  });
});
