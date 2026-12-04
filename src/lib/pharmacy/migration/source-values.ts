/**
 * PH-MIG / MIG-01 — reading raw incumbent cells.
 *
 * Every function here returns `null` for anything it cannot read EXACTLY. None
 * of them guesses, rounds, or substitutes a default: an unreadable cell becomes
 * `null` here and an exception row upstream (MIG-02, "missing batch/expiry/MRP
 * is never silently defaulted"). A defaulting parser would satisfy the type
 * system and destroy the acceptance criterion.
 *
 * Money is canonical INTEGER minor units (`bigint`), never a float.
 */

/** Raised when source text cannot be split into cells exactly (an unclosed quote). */
export class SourceTextError extends Error {}

/** Delimiters seen in real pharmacy exports, most specific first. */
const CANDIDATE_DELIMITERS = ['\t', '|', ';', ','] as const;

export type SourceTable = {
  readonly headers: readonly string[];
  /** One entry per data row, aligned to `headers`; short rows are padded. */
  readonly rows: readonly (readonly string[])[];
};

/**
 * Parse delimited text (CSV, TSV, and the tab-delimited ".xls" that Abuzar-class
 * DOS/Windows retail software actually emits) into a table.
 *
 * Quoting follows RFC 4180: a field may be double-quoted, and a doubled quote
 * inside a quoted field is one literal quote. Line endings may be LF or CRLF.
 * A quoted field still open at the end of the text throws `SourceTextError`:
 * the rest of the file would otherwise be read as one apparently valid cell.
 *
 * TO CONFIRM IN PHASE 0: real exports may arrive in a non-UTF-8 Windows code
 * page. Decoding bytes to text happens before this function; this lane takes
 * text and records the source file's hash so a wrong decode is detectable rather
 * than silently absorbed.
 */
export function parseDelimitedText(text: string): SourceTable {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (withoutBom.trim().length === 0) return { headers: [], rows: [] };

  const delimiter = detectDelimiter(withoutBom);
  const records = splitRecords(withoutBom, delimiter);
  const [headerRecord, ...dataRecords] = records;
  if (!headerRecord) return { headers: [], rows: [] };

  const headers = headerRecord.map((header) => header.trim());
  const rows = dataRecords
    // A trailing newline yields one empty record; an all-blank row carries no
    // incumbent record and is not an exception either.
    .filter((record) => record.some((cell) => cell.trim().length > 0))
    .map((record) => headers.map((_header, index) => (record[index] ?? '').trim()));

  return { headers, rows };
}

/**
 * Parse delimited text into raw records WITHOUT treating the first line as the
 * header and without truncating any record to the first line's width.
 *
 * For reports that open with a preamble (firm name, report title) above the
 * real header row. The delimiter is the candidate that appears most often in
 * any single line among the first `scanLines` lines, so a one-cell title line
 * cannot force the wrong delimiter. All-blank records are omitted; cells are
 * trimmed.
 */
export function parseDelimitedRecords(text: string, scanLines = 15): string[][] {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (withoutBom.trim().length === 0) return [];

  const sample = withoutBom.split(/\r?\n/, scanLines);
  let delimiter = ',';
  let bestCount = 0;
  for (const candidate of CANDIDATE_DELIMITERS) {
    const count = Math.max(0, ...sample.map((line) => countOutsideQuotes(line, candidate)));
    if (count > bestCount) {
      delimiter = candidate;
      bestCount = count;
    }
  }

  return splitRecords(withoutBom, delimiter)
    .map((record) => record.map((cell) => cell.trim()))
    .filter((record) => record.some((cell) => cell.length > 0));
}

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  let best = ',';
  let bestCount = 0;
  for (const candidate of CANDIDATE_DELIMITERS) {
    const count = countOutsideQuotes(firstLine, candidate);
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

function countOutsideQuotes(line: string, delimiter: string): number {
  let inQuotes = false;
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && character === delimiter) count += 1;
  }
  return count;
}

function splitRecords(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];

    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += character;
      }
      continue;
    }

    if (character === '"') {
      inQuotes = true;
    } else if (character === delimiter) {
      record.push(field);
      field = '';
    } else if (character === '\n') {
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else if (character !== '\r') {
      field += character;
    }
  }

  if (inQuotes) {
    throw new SourceTextError(
      `Record ${records.length + 1} opens a quoted cell that is never closed. Export the file again.`
    );
  }
  record.push(field);
  records.push(record);
  return records;
}

/**
 * An optionally signed decimal number whose whole part's commas, if any, are exact
 * grouping: thousands ("1,250", "12,345,678") or South Asian lakh ("1,25,000",
 * "12,34,567"). Any other comma ("12,50", a decimal comma; "1,2"; a mix of both
 * styles; a first group that is zero or zero-padded, "0,250" or "01,250") is
 * ambiguous and does not match, so the cell is refused rather than read as a
 * different number.
 */
const GROUPED_NUMBER = /^(-?)([1-9]\d{0,2}(?:,\d{3})+|[1-9]\d?(?:,\d{2})+,\d{3}|\d+)(?:\.(\d+))?$/;

function readGroupedNumber(
  value: string
): { sign: string; whole: string; fraction: string | undefined } | null {
  const match = GROUPED_NUMBER.exec(value);
  if (!match) return null;
  return { sign: match[1]!, whole: match[2]!.replace(/,/g, ''), fraction: match[3] };
}

/** Cells the incumbent uses to mean "nothing here". */
const BLANK_TOKENS = new Set(['', '-', '--', 'n/a', 'na', 'nil', 'null', 'none', '.']);

export function isBlank(raw: string | undefined): boolean {
  return raw === undefined || BLANK_TOKENS.has(raw.trim().toLowerCase());
}

export function readText(raw: string | undefined): string | null {
  if (isBlank(raw)) return null;
  return raw!.trim().replace(/\s+/g, ' ');
}

/**
 * Read a money cell into integer minor units (paisa for PKR).
 *
 * Accepts a leading currency word or symbol, comma thousands grouping, and up to two
 * decimal places. Further decimals are accepted only when they are all zero
 * ("250.0000", as a legacy database export writes a price), since dropping them
 * is exact. Returns `null` — never a rounded value — for anything else,
 * including a non-zero third decimal, because rounding an incumbent price
 * silently changes what the pharmacy charges, and a comma that is not exact
 * thousands grouping ("12,50" is 12.50 in a decimal-comma export, not 1250).
 */
export function readMoneyMinor(raw: string | undefined, minorUnitDigits = 2): bigint | null {
  if (isBlank(raw)) return null;
  const cleaned = raw!.trim().replace(/^(?:rs\.?|pkr|₨)\s*/i, '');
  const number = readGroupedNumber(cleaned);
  if (!number) return null;

  const { sign, whole, fraction: written = '' } = number;
  if (/[^0]/.test(written.slice(minorUnitDigits))) return null;
  const fraction = written.slice(0, minorUnitDigits);

  const padded = fraction.padEnd(minorUnitDigits, '0');
  const magnitude = BigInt(whole + padded);
  return sign === '-' ? -magnitude : magnitude;
}

/**
 * Read a stock quantity as a canonical integer count.
 *
 * A fractional quantity is NOT rounded: it means the incumbent counted in a unit
 * this profiler cannot name, which is exactly the UNIT_AMBIGUOUS bucket. A comma
 * is read only as exact thousands grouping, as for money.
 */
export function readQuantity(raw: string | undefined): bigint | null {
  if (isBlank(raw)) return null;
  const number = readGroupedNumber(raw!.trim());
  if (!number || /[^0]/.test(number.fraction ?? '')) return null;
  return BigInt(number.sign + number.whole);
}

const FULL_MONTH_NAMES = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

/** A month word is its full name, its three-letter abbreviation, or "sept"; nothing else. */
const MONTH_NAMES: ReadonlyMap<string, number> = new Map([
  ...FULL_MONTH_NAMES.map((name, index) => [name, index + 1] as const),
  ...FULL_MONTH_NAMES.map((name, index) => [name.slice(0, 3), index + 1] as const),
  ['sept', 9],
]);

/** No medicine expiry is written in the first century; a smaller year is junk, not 19yy. */
const MIN_WRITTEN_YEAR = 100;

/**
 * Read a medicine expiry into the LAST day of the expiry month, as a UTC date.
 *
 * Pharmacy expiry is a month, not a day: a pack marked "03/2027" is saleable
 * through 31 March 2027. Collapsing that to the 1st would quarantine a month of
 * saleable stock, so the month-precision forms resolve to the month end.
 *
 * TO CONFIRM IN PHASE 0: the day/month order of a numeric `dd/mm/yyyy` cell.
 * Pakistani retail software writes day-first, which is what this assumes. A cell
 * whose first component exceeds 12 proves day-first; a genuinely ambiguous cell
 * (both components ≤ 12) is read day-first and CANNOT be distinguished from a
 * US-ordered export by inspection. Confirm against a real Abuzar file before the
 * first live cutover.
 */
export function readExpiryDate(raw: string | undefined): Date | null {
  if (isBlank(raw)) return null;
  const value = raw!.trim();

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (iso) return exactDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const isoMonth = /^(\d{4})-(\d{2})$/.exec(value);
  if (isoMonth) return endOfMonth(Number(isoMonth[1]), Number(isoMonth[2]));

  const named = /^([A-Za-z]{3,9})[-\s/](\d{2}|\d{4})$/.exec(value);
  if (named) {
    const month = MONTH_NAMES.get(named[1]!.toLowerCase());
    if (month === undefined) return null;
    return endOfMonth(expandYear(named[2]!), month);
  }

  const numericMonth = /^(\d{1,2})[/-](\d{2}|\d{4})$/.exec(value);
  if (numericMonth) {
    const month = Number(numericMonth[1]);
    if (month < 1 || month > 12) return null;
    return endOfMonth(expandYear(numericMonth[2]!), month);
  }

  const dayFirst = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(value);
  if (dayFirst) {
    return exactDate(expandYear(dayFirst[3]!), Number(dayFirst[2]), Number(dayFirst[1]));
  }

  return null;
}

/**
 * TO CONFIRM IN PHASE 0: two-digit years. A medicine expiry is always in the
 * future relative to its manufacture, and no in-scope export predates 2000, so
 * `yy` expands to `20yy`.
 */
function expandYear(raw: string): number {
  return raw.length === 4 ? Number(raw) : 2000 + Number(raw);
}

function exactDate(year: number, month: number, day: number): Date | null {
  if (year < MIN_WRITTEN_YEAR || month < 1 || month > 12 || day < 1) return null;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  // Reject 31 February rather than letting Date roll it into March.
  if (candidate.getUTCMonth() !== month - 1 || candidate.getUTCDate() !== day) return null;
  return candidate;
}

function endOfMonth(year: number, month: number): Date | null {
  if (year < MIN_WRITTEN_YEAR || month < 1 || month > 12) return null;
  return new Date(Date.UTC(year, month, 0));
}

/**
 * True when a pack label states a dosage/net strength ("500mg", "30 g", "5%") rather than a
 * count of units per pack. `readPackFactor` reads the digits of such a label, so a PACKS
 * quantity must never be multiplied by it.
 */
export function isStrengthPackLabel(raw: string | undefined): boolean {
  if (isBlank(raw)) return false;
  return /\d\s*(?:mg|mcg|µg|ug|g|gm|kg|iu|meq|mmol|%)(?![a-z])/i.test(raw!);
}

/**
 * True when a pack label states a strength ("500mg") or a volume ("100ML", "1 L") rather
 * than a count. Such a label is a fact about the product, not a review item: it only
 * becomes UNIT_AMBIGUOUS where an import would multiply a pack quantity by it.
 */
export function isMeasuredPackLabel(raw: string | undefined): boolean {
  if (isStrengthPackLabel(raw)) return true;
  return !isBlank(raw) && /\d\s*(?:ml|mls|l|ltrs?|litres?|liters?)(?![a-z])/i.test(raw!);
}

/**
 * Read a pack label into the integer number of canonical units it contains.
 *
 * Handles the two forms these exports use: a multiplied grid ("10x10", "1 x 20")
 * and a counted unit ("20 Tabs", "10.0000"). Returns `null` when the label names
 * no countable quantity, which raises UNIT_AMBIGUOUS rather than assuming 1 —
 * assuming 1 would silently misstate every opening stock figure for that pack. A
 * volume or mass ("100ML", "1 L", "30 g") is one container's contents, not a count
 * of units, so it is `null` too: 2 packs of "100ML" are not 200 units.
 */
const MEASURED_UNITS: ReadonlySet<string> = new Set([
  'ml',
  'mls',
  'l',
  'ltr',
  'ltrs',
  'litre',
  'litres',
  'liter',
  'liters',
  'g',
  'gm',
  'gms',
  'gram',
  'grams',
  'kg',
  'mg',
  'mcg',
]);

export function readPackFactor(raw: string | undefined): bigint | null {
  if (isBlank(raw)) return null;
  const value = raw!
    .trim()
    .toLowerCase()
    .replace(/['’]s\b/g, '');

  const grid = /^(\d+)\s*[x*]\s*(\d+)\s*([a-z]+)?$/.exec(value);
  if (grid) {
    if (MEASURED_UNITS.has(grid[3] ?? '')) return null;
    const factor = BigInt(grid[1]!) * BigInt(grid[2]!);
    return factor > BigInt(0) ? factor : null;
  }

  // A legacy database export writes a whole count as "10.0000"; any non-zero
  // fraction is still not a countable unit.
  const counted = /^(\d+)(?:\.0+)?\s*([a-z]+)?$/.exec(value);
  if (counted && !MEASURED_UNITS.has(counted[2] ?? '')) {
    const factor = BigInt(counted[1]!);
    return factor > BigInt(0) ? factor : null;
  }

  return null;
}
