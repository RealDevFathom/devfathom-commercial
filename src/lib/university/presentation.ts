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
const opaque = /\b(?:[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|c[a-z\d]{24,31})\b/i;
export function visibleColumn(key: string) {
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
        .map(([k, v]) => plainLabel(k) + ' ' + displayValue(v))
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
