import type { DraftSignal, SignalFacts } from '../../stock-signals';

type Branch = Pick<SignalFacts, 'organizationId' | 'branchId'>;
type ReportSignal = Pick<DraftSignal, 'kind' | 'medicineId' | 'neededUnits' | 'explanation'>;

type InventoryReportInput = Branch & {
  /** Current, live signals for this branch. Null means evaluation is unconfirmed. */
  signals: readonly (Branch & ReportSignal)[] | null;
  /**
   * Complete branch history through the report instant, including depleted lots.
   * Use medicines from received lots, never just today's positive balances or
   * the filtered report page. Pass null for incomplete or unavailable history.
   */
  history: (Branch & { receivedMedicineIds: ReadonlySet<string> }) | null;
};

/** Interpret an already authorized branch snapshot without changing operational signals. */
export function presentInventorySignals(input: InventoryReportInput) {
  const { signals, history } = input;
  const inScope = (row: Branch) =>
    row.organizationId === input.organizationId && row.branchId === input.branchId;
  if ((history && !inScope(history)) || signals?.some((signal) => !inScope(signal))) {
    throw new RangeError('Inventory report inputs must belong to the same branch.');
  }

  const rows: ReportSignal[] = [];
  let stockoutCount = 0;
  for (const { kind, medicineId, neededUnits, explanation } of signals ?? []) {
    if (kind === 'STOCKOUT' || kind === 'PROJECTED_STOCKOUT') {
      if (!history?.receivedMedicineIds.has(medicineId)) continue;
      if (kind === 'STOCKOUT') stockoutCount++;
    }
    rows.push({ kind, medicineId, neededUnits, explanation });
  }

  return {
    signals: rows,
    stockoutCount: history && signals ? stockoutCount : null,
    guidance: !history
      ? 'Stock history is unavailable. Check the branch history before reviewing stockouts.'
      : history.receivedMedicineIds.size === 0
        ? 'No stock has been received at this branch. Import opening stock or record the first delivery.'
        : !signals
          ? 'Stock signals are unavailable. Check when this branch last calculated them.'
          : null,
  };
}
