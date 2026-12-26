import { csvCell } from '@/lib/csv';

/** Quote a value for CSV and prevent text cells from being evaluated as spreadsheet formulas. */
export function financeCsvCell(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return `"${value}"`;
  return csvCell(value);
}

/** Fetch every matching page before downloading. Never save an incomplete ledger on failure. */
export async function readTransactionExport<T extends { id: string }>(
  fetchPage: (cursor: string | undefined, limit: number) => Promise<T[]>
): Promise<T[]> {
  const limit = 100;
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPage(cursor, limit);
    for (const row of page) {
      if (seen.has(row.id)) throw new Error('The ledger changed during export.');
      seen.add(row.id);
      rows.push(row);
    }
    if (page.length < limit) return rows;
    cursor = page[page.length - 1].id;
  }
}
