import { moneyLabel } from '@/lib/finance/currency';

const acronyms: Record<string, string> = {
  pkr: 'PKR',
  hec: 'HEC',
  iban: 'IBAN',
  cgpa: 'CGPA',
  lms: 'LMS',
  sha256: 'SHA-256',
  pqr: 'PQR',
  ref: 'reference',
};
export function plainLabel(key: string) {
  const words = key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .toLowerCase()
    .split(' ')
    .map((w) => acronyms[w] ?? w)
    .join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
// Money is stored in paisa (or "minor" units) and staff enter it in rupees, so screens
// show it in PKR too. A bare `pkr` column already holds rupees.
const paisaKey = /(?:^|_)(?:paisa|minor)$|[a-z](?:Paisa|Minor)$/;
const rupeeKey = /(?:^|_)(?:pkr|PKR)$|[a-z]Pkr$/;
function moneyKey(key: string) {
  return paisaKey.test(key) ? 100 : rupeeKey.test(key) ? 1 : 0;
}
function moneyBase(key: string) {
  return key.replace(/_?(?:paisa|minor|pkr)$/i, '');
}
/** Formats a stored paisa amount as PKR with the shared money formatter. */
export function paisaLabel(paisa: unknown): string {
  return numericValue(paisa) ? moneyLabel(Number(paisa) / 100, 'PKR') : displayValue(paisa);
}
/** Column or result label; money keys lose their storage unit ("fee_paisa" -> "Fee"). */
export function columnLabel(key: string) {
  if (key === 'transaction_id') return 'Transaction reference';
  if (!moneyKey(key)) return plainLabel(key);
  const base = moneyBase(key);
  return base ? plainLabel(base) : 'Amount';
}
/** Cell or result value; money keys are shown in PKR whatever unit they are stored in. */
export function fieldValue(key: string, value: unknown): string {
  // Legacy printed challans use the original service reference. Permit
  // only that precise business format in its own reference or ledger field.
  if (
    typeof value === 'string' &&
    ['reference', 'record', 'charge_reference', 'chargeReference'].includes(key) &&
    /^(?:charge\/)?(?:SERVICE|DINING)-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(value)
  )
    return value;
  if (['provider', 'transaction_id', 'transaction'].includes(key) && typeof value === 'string')
    return value;
  const divisor = moneyKey(key);
  if (!divisor || !numericValue(value)) return displayValue(value);
  return moneyLabel(Number(value) / divisor, 'PKR');
}
export function fieldLabel(label: string) {
  return label
    .replace(/\s+ID\b/g, '')
    .replace(' from organization API settings', '')
    .replace('Staff user', 'Staff member')
    .replace('Student person', 'Student')
    .replace('Academic person', 'Student')
    .replace(/\s+\(blank for institution\)/, '');
}
export function optionLabel(value: string) {
  return /^[A-Z][A-Z\d_]*$/.test(value) ? plainLabel(value) : value;
}
export function purchasePaymentStatus(goods: unknown, invoice: unknown, settlement: unknown) {
  if (settlement) return 'SETTLED';
  if (invoice) return 'INVOICED';
  return goods === 'RECEIVED' ? 'AWAITING_INVOICE' : 'NOT_DUE';
}
const opaque = /\b(?:[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|c[a-z\d]{24,31})\b/i;
export function visibleColumn(key: string) {
  if (key === 'transaction_id') return true;
  if (key === 'previewToken') return false;
  return !/(?:^id$|Id$|Ids$|_ids?$|_by$|_key$|^related$|^target$|^payload$|^manifest$|^ciphertext$)/.test(
    key
  );
}
export function numericValue(value: unknown) {
  return (
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value))
  );
}
export function displayValue(value: unknown): string {
  if (value == null || value === '') return '—';
  if (value instanceof Date) return value.toLocaleString('en-PK', { timeZone: 'Asia/Karachi' });
  if (Array.isArray(value))
    return (
      value
        .map(displayValue)
        .filter((v) => v !== '—')
        .join(', ') || '—'
    );
  if (typeof value === 'object')
    return (
      Object.entries(value)
        .filter(([k]) => visibleColumn(k))
        .map(([k, v]) => columnLabel(k) + ' ' + fieldValue(k, v))
        .join(' · ') || '—'
    );
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number' || typeof value === 'bigint')
    return value.toLocaleString('en-PK', { maximumFractionDigits: 6 });
  const text = String(value);
  if (opaque.test(text)) return '—';
  if (/^[{[]/.test(text)) {
    try {
      return displayValue(JSON.parse(text));
    } catch {
      /* A staff-authored label can start with punctuation. */
    }
  }
  return optionLabel(text);
}
