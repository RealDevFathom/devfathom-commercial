import 'server-only';

import { renderStockComposition } from '@/lib/pharmacy/counter';
import type { InventoryLotRow } from './inventory-lot-page';
import type { InventoryLotPageInput } from './inventory-lot-page-input';
import { batchNumberLabel, batchPhrase } from './unrecorded-batch';

/** Matches a picker offers for one typed search. */
export const INVENTORY_PICKER_LIMIT = 20;

export type InventoryPickerKind = 'count' | 'writeOff' | 'transfer' | 'recall';
export const INVENTORY_PICKER_KINDS: readonly InventoryPickerKind[] = [
  'count',
  'writeOff',
  'transfer',
  'recall',
];

export type InventoryPickerOption = { value: string; label: string };

/**
 * The read each picker makes: the same gated `inventoryLotPage` as the lists, with a search
 * term, so any lot of the branch is reachable. Count and transfer take available stock, a
 * write-off also takes held stock, and a recall names a batch, so it must offer a batch with no
 * stock left (status "all"), as the picker did before the lists were paged.
 */
export function inventoryPickerQuery(
  kind: InventoryPickerKind,
  search: string
): Pick<InventoryLotPageInput, 'status' | 'sort' | 'pageSize' | 'search' | 'page'> {
  return {
    status: kind === 'recall' ? 'all' : kind === 'writeOff' ? 'stocked' : 'available',
    sort: 'medicine',
    pageSize: INVENTORY_PICKER_LIMIT,
    page: 1,
    search: search.trim().slice(0, 100),
  };
}

const label = (value: string) =>
  value
    .toLowerCase()
    .replaceAll('_', ' ')
    .replace(/^./, (c) => c.toUpperCase());

const productLabel = (lot: InventoryLotRow) => {
  const composition = renderStockComposition(lot.batch.medicine.strengths);
  return composition
    ? `${lot.batch.medicine.productName} (${composition})`
    : lot.batch.medicine.productName;
};

/** The options for one picker, in the shape its form submits (`lot:location[:disposition]`). */
export function inventoryPickerOptions(
  kind: InventoryPickerKind,
  rows: readonly InventoryLotRow[]
): InventoryPickerOption[] {
  if (kind === 'recall') {
    const seen = new Set<string>();
    return rows.flatMap((lot) => {
      if (seen.has(lot.batch.id)) return [];
      seen.add(lot.batch.id);
      return [
        {
          value: lot.batch.id,
          label: `${productLabel(lot)} · ${batchPhrase(lot.batch.batchNumber, 'batch')}`,
        },
      ];
    });
  }
  const dispositions = kind === 'writeOff' ? ['AVAILABLE', 'QUARANTINE', 'DAMAGED'] : ['AVAILABLE'];
  return rows.flatMap((lot) =>
    lot.balances
      .filter((b) => dispositions.includes(b.disposition) && b.onHandUnits > 0)
      .map((b) => {
        const batch =
          kind === 'count'
            ? batchPhrase(lot.batch.batchNumber, 'batch')
            : batchNumberLabel(lot.batch.batchNumber);
        const base = `${productLabel(lot)} · ${batch} · ${b.location.name}`;
        return kind === 'writeOff'
          ? {
              value: `${lot.id}:${b.stockLocationId}:${b.disposition}`,
              label: `${base} · ${label(b.disposition)}`,
            }
          : { value: `${lot.id}:${b.stockLocationId}`, label: base };
      })
  );
}
