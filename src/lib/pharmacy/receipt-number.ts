export type CounterReceiptLocale = 'en' | 'ur';

/**
 * Minor units as a fixed two-decimal string, computed on integers.
 *
 * Never divides by 100 in floating point: `Math.round(x / 100 * 100)` is how a
 * receipt total starts disagreeing with the ledger by a paisa.
 */
export function formatMinor(amountMinor: number, locale: CounterReceiptLocale = 'en'): string {
  if (!Number.isSafeInteger(amountMinor)) return localizeReceiptNumber('0.00', locale);
  const negative = amountMinor < 0;
  const absolute = Math.abs(amountMinor);
  const major = Math.floor(absolute / 100);
  const fraction = absolute % 100;
  return localizeReceiptNumber(
    `${negative ? '-' : ''}${major}.${String(fraction).padStart(2, '0')}`,
    locale
  );
}

/** Extended Arabic-Indic digits (U+06F0–U+06F9), the digit set Urdu uses. */
const URDU_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'] as const;
/** Arabic decimal separator (U+066B), CLDR's decimal for `ur-u-nu-arabext`. */
const URDU_DECIMAL_SEPARATOR = '٫';
/** Arabic thousands separator (U+066C). */
const URDU_GROUP_SEPARATOR = '٬';

/**
 * An already-computed ASCII receipt number rendered in the locale's digits.
 *
 * Deliberately a character mapping rather than `Intl.NumberFormat`: the amount
 * is computed once on integers, and the glyphs must not depend on the ICU data
 * a given browser or Node build ships (bidi marks, grouping, a missing
 * numbering system). English stays byte-for-byte unchanged.
 */
export function localizeReceiptNumber(value: string, locale: CounterReceiptLocale): string {
  if (locale !== 'ur') return value;
  return value.replace(/[0-9.]/g, (char) =>
    char === '.' ? URDU_DECIMAL_SEPARATOR : URDU_DIGITS[Number(char)]!
  );
}

/**
 * What a customer reads on a printed receipt or report: the same integer arithmetic as
 * `formatMinor`, with thousands grouped (1,234,567.50). `formatMinor` stays ungrouped because
 * counter inputs are filled from it and must still parse.
 */
export function formatMinorGrouped(
  amountMinor: number,
  locale: CounterReceiptLocale = 'en'
): string {
  const plain = formatMinor(amountMinor, 'en');
  if (plain === '0.00' && !Number.isSafeInteger(amountMinor))
    return localizeReceiptNumber(plain, locale);
  const [whole, fraction] = plain.split('.');
  const sign = whole.startsWith('-') ? '-' : '';
  const grouped = whole.replace('-', '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const text = `${sign}${grouped}.${fraction}`;
  return locale === 'ur'
    ? localizeReceiptNumber(text, locale).replaceAll(',', URDU_GROUP_SEPARATOR)
    : text;
}
