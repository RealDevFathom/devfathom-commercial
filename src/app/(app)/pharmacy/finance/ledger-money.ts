/**
 * Integer minor units (a number, digit string or bigint) as major units with comma grouping and
 * two decimals: "1,234,567.50". Exact for any size, so a ledger total never loses a paisa.
 * The counter receipt's `formatMinorGrouped` only takes safe-integer numbers, which is not enough
 * for ledger totals that arrive as digit strings.
 */
export function formatLedgerMinor(amountMinor: string | number | bigint): string {
  const value = BigInt(amountMinor);
  const negative = value < BigInt(0);
  const absolute = negative ? -value : value;
  const major = (absolute / BigInt(100)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = String(absolute % BigInt(100)).padStart(2, '0');
  return `${negative ? '-' : ''}${major}.${fraction}`;
}
