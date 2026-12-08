import {
  UNTRACKED_RECALL_NOTICE,
  untrackedUnitsLabels,
  type UntrackedStockRow,
} from '@/lib/pharmacy/untracked-stock';

/**
 * UR1: shown wherever a recall concerns a medicine that has untracked stock on hand (received
 * below box level with no batch or expiry). It is information for a hand check only: nothing is
 * blocked, quarantined or recalled because of it.
 */
export function UntrackedStockNotice({ rows }: { rows: readonly UntrackedStockRow[] }) {
  if (rows.length === 0) return null;
  return (
    <div
      role="note"
      className="rounded-[var(--radius-sm)] border border-warning/30 bg-warning/10 p-3 text-sm text-text-body"
    >
      <p className="font-medium text-text-strong">
        Untracked stock of this medicine exists — check it by hand
      </p>
      <p className="mt-1 text-text-body">{UNTRACKED_RECALL_NOTICE}</p>
      <ul className="mt-2 space-y-1">
        {rows.map((row) => (
          <li
            key={`${row.branchId}:${row.stockLocationId}`}
            className="flex flex-col gap-0.5 tabular-nums sm:flex-row sm:justify-between sm:gap-4"
          >
            <span>
              {row.branchName} · {row.locationName}
            </span>
            <span className="flex flex-col sm:items-end">
              {untrackedUnitsLabels(row).map((label) => (
                <span key={label}>{label}</span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
