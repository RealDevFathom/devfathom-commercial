/**
 * The one folio sign convention (migration 20261101000000): every amount is a
 * non-negative BigInt minor-unit snapshot. A correction is a positive copy of
 * the original naming it in `reversesEntryId`, so the balance subtracts it.
 */
export type FolioEntryAmount = {
  grossMinor: bigint;
  currency: string;
  reversesEntryId: string | null;
};
export type FolioPaymentAmount = {
  amountMinor: bigint;
  currency: string;
  direction: 'COLLECTION' | 'REFUND';
};

/** Charges minus reversals, minus collections, plus refunds. Positive means the guest owes. */
export function calculateFolioBalance(
  currency: string,
  entries: readonly FolioEntryAmount[],
  payments: readonly FolioPaymentAmount[]
): bigint {
  for (const row of [...entries, ...payments]) {
    if (row.currency !== currency) throw new Error('Folio currency mismatch.');
  }
  const charges = entries.reduce(
    (sum, row) => (row.reversesEntryId ? sum - row.grossMinor : sum + row.grossMinor),
    BigInt(0)
  );
  return payments.reduce(
    (sum, row) => (row.direction === 'REFUND' ? sum + row.amountMinor : sum - row.amountMinor),
    charges
  );
}

/**
 * Stay timestamps are instants. Keep the booked civil dates separate and
 * render actual dates in the property's zone even when reprinting elsewhere.
 * A cancelled, expired or legacy folio may have no checkout. Its last
 * update is the transition to CLOSED, not evidence that a guest stayed.
 */
export function folioDates(
  folio: {
    status: 'OPEN' | 'CLOSED';
    updatedAt: Date;
    reservation: { checkedInAt: Date | null; checkedOutAt: Date | null };
  },
  timezone: string
) {
  const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone });
  const { checkedInAt, checkedOutAt } = folio.reservation;
  const checkInDate = checkedInAt ? calendar.format(checkedInAt) : null;
  const checkOutDate = checkedOutAt ? calendar.format(checkedOutAt) : null;
  return {
    timezone,
    checkInDate,
    checkOutDate,
    invoiceDate:
      folio.status === 'CLOSED' ? (checkOutDate ?? calendar.format(folio.updatedAt)) : null,
  };
}
