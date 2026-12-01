import { describe, expect, it } from 'vitest';
import {
  isBlank,
  isStrengthPackLabel,
  parseDelimitedRecords,
  parseDelimitedText,
  readExpiryDate,
  readMoneyMinor,
  readPackFactor,
  readQuantity,
  readText,
} from './source-values';

describe('delimited source values', () => {
  it.each([',', '\t', '|', ';'])(
    'reads %j with BOM, CRLF, quoting and ragged rows',
    (separator) => {
      const text = [
        `\uFEFF  Code  ${separator}Note`,
        `001${separator}"a${separator}b ""quoted""\r\nline"`,
        '002',
        ` ${separator} `,
        `003${separator}note${separator}extra`,
        '',
      ].join('\r\n');
      expect(parseDelimitedText(text)).toEqual({
        headers: ['Code', 'Note'],
        rows: [
          ['001', `a${separator}b "quoted"\r\nline`],
          ['002', ''],
          ['003', 'note'],
        ],
      });
    }
  );

  it.each(['', '\uFEFF', ' \r\n\t '])('returns no records for blank input %j', (text) => {
    expect(parseDelimitedText(text)).toEqual({ headers: [], rows: [] });
    expect(parseDelimitedRecords(text)).toEqual([]);
  });

  it('keeps a header-only table and ignores separators inside quoted headers', () => {
    expect(parseDelimitedText('"Note,a,b,c"|Code')).toEqual({
      headers: ['Note,a,b,c', 'Code'],
      rows: [],
    });
  });

  it('looks past a preamble without truncating wider records', () => {
    expect(parseDelimitedRecords('\uFEFF Report \n\nCode;Qty\n001;2;extra\n ; ; \n002')).toEqual([
      ['Report'],
      ['Code', 'Qty'],
      ['001', '2', 'extra'],
      ['002'],
    ]);
  });

  it('honors zero, negative, explicit and default delimiter scan bounds', () => {
    const text = `${'Report\n'.repeat(14)}Code|Qty\n001|2`;
    for (const bound of [0, 14]) {
      expect(parseDelimitedRecords(text, bound).slice(-2)).toEqual([['Code|Qty'], ['001|2']]);
    }
    for (const bound of [15, undefined, -1]) {
      expect(parseDelimitedRecords(text, bound).slice(-2)).toEqual([
        ['Code', 'Qty'],
        ['001', '2'],
      ]);
    }
  });

  // An unterminated field currently becomes an apparently valid cell after EOF.
  it.fails('does not accept an unfinished quoted value as an exact cell', () => {
    expect(parseDelimitedText('Code,Qty\n001,"20').rows).not.toContainEqual(['001', '20']);
  });
});

describe('exact source cells', () => {
  it.each([undefined, ' ', '-', '--', ' n/A ', ' NA ', 'NIL', 'Null', 'nonE', '.'])(
    'treats %j as absent for every cell reader',
    (raw) => {
      expect(isBlank(raw)).toBe(true);
      expect(readText(raw)).toBeNull();
      expect(readMoneyMinor(raw)).toBeNull();
      expect(readQuantity(raw)).toBeNull();
      expect(readExpiryDate(raw)).toBeNull();
      expect(readPackFactor(raw)).toBeNull();
      expect(isStrengthPackLabel(raw)).toBe(false);
    }
  );

  it('preserves case, punctuation and code zeroes while normalizing whitespace', () => {
    expect(readText('  A-001\t\n   / B  ')).toBe('A-001 / B');
    expect(isBlank('0')).toBe(false);
    expect(readText('0')).toBe('0');
  });

  it.each([
    ['Rs. 1,234.50', 2, BigInt(123450)],
    ['PKR -2.5', 2, BigInt(-250)],
    ['₨ 0.00', 2, BigInt(0)],
    ['-0', 2, BigInt(0)],
    ['250.0000', 2, BigInt(25000)],
    ['9007199254740993.01', 2, BigInt('900719925474099301')],
    ['25.000', 0, BigInt(25)],
    ['2.345000', 3, BigInt(2345)],
    ['2.1', 3, BigInt(2100)],
  ] as const)('reads %j with scale %i exactly', (raw, scale, expected) => {
    expect(readMoneyMinor(raw, scale)).toBe(expected);
  });

  it.each([
    ['1.005', 2],
    ['-1.0001', 2],
    ['2.01', 0],
    ['2.3451', 3],
    ['1e3', 2],
    ['+12', 2],
    ['1.', 2],
    ['.5', 2],
    ['Rs.', 2],
    ['25 units', 2],
    ['12 34', 2],
  ] as const)('refuses unreadable or inexact money %j at scale %i', (raw, scale) => {
    expect(readMoneyMinor(raw, scale)).toBeNull();
  });

  it.each([
    ['0', BigInt(0)],
    ['-1,024.000', BigInt(-1024)],
    ['9007199254740993', BigInt('9007199254740993')],
  ] as const)('reads whole quantity %j exactly', (raw, expected) =>
    expect(readQuantity(raw)).toBe(expected)
  );

  it.each(['1.1', '-0.1', '1e3', '+1', '1.', '2 tabs'])('refuses quantity %j', (raw) => {
    expect(readQuantity(raw)).toBeNull();
  });

  // Blind comma removal interprets malformed digit grouping as a different number.
  it.fails('rejects invalid money grouping', () => {
    expect(readMoneyMinor('1,2.50')).toBeNull();
  });

  // The quantity parser has the same independent grouping issue.
  it.fails('rejects invalid quantity grouping', () => {
    expect(readQuantity('1,2')).toBeNull();
  });

  it.each([
    [' 2028-02-29 ', '2028-02-29'],
    ['2027-02', '2027-02-28'],
    ['2028-02', '2028-02-29'],
    ['2100-02', '2100-02-28'],
    ['9999-12', '9999-12-31'],
    ['February 28', '2028-02-29'],
    ['sEp-00', '2000-09-30'],
    ['Dec/99', '2099-12-31'],
    ['4/2027', '2027-04-30'],
    ['12-27', '2027-12-31'],
    ['03/04/27', '2027-04-03'],
    ['31-12-2099', '2099-12-31'],
  ])('normalizes %j to the exact UTC date', (raw, date) => {
    expect(readExpiryDate(raw)?.toISOString()).toBe(`${date}T00:00:00.000Z`);
  });

  it.each([
    '2027-02-29',
    '2027-04-31',
    '2027-01-00',
    '2027-00-01',
    '2027-13-01',
    '2027-00',
    '2027-13',
    '0/27',
    '13/27',
    '-1/27',
    '00/04/27',
    '04/13/27',
    'AprilishXX 27',
    'Not 27',
    '2027-04-01T01:00:00Z',
    '2027',
  ])('refuses invalid expiry %j', (raw) => {
    expect(readExpiryDate(raw)).toBeNull();
  });

  // Date.UTC remaps four-digit input years 0000–0099 to 1900–1999.
  it.fails('does not silently remap the written four-digit year', () => {
    expect(readExpiryDate('0099-01-01')?.toISOString()).toBe('0099-01-01T00:00:00.000Z');
  });

  // Looking at only the first three letters also accepts unrecognized month words.
  it.fails('refuses a misspelled month rather than treating its prefix as a date', () => {
    expect(readExpiryDate('Apricot 27')).toBeNull();
  });

  it.each([
    ['10x10', BigInt(100)],
    ['1 * 20 tabs', BigInt(20)],
    ['20 Tab’s', BigInt(20)],
    ['100ML', BigInt(100)],
    ['10.0000', BigInt(10)],
    ['9007199254740993x2', BigInt('18014398509481986')],
  ] as const)('reads pack %j without rounding', (raw, expected) => {
    expect(readPackFactor(raw)).toBe(expected);
  });

  it.each(['0', '0x20', '20x0', '-1', '1x-5', '0.00', '10.1', 'bottle', 'case of 6'])(
    'refuses uncountable pack %j',
    (raw) => expect(readPackFactor(raw)).toBeNull()
  );

  it.each(['500mg', '2 MCG', '2 µg', '2ug', '30 g', '1 GM', '2 kg', '4 IU', '3meq', '4mmol', '5%'])(
    'recognizes strength %j before pack conversion',
    (raw) => expect(isStrengthPackLabel(raw)).toBe(true)
  );

  it.each(['10x10', '100ML', '20 tabs', '30 gramsize'])(
    'does not mistake %j for strength',
    (raw) => {
      expect(isStrengthPackLabel(raw)).toBe(false);
    }
  );
});
