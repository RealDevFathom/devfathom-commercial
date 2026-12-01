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
  SourceTextError,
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

  // An unterminated field must not become an apparently valid cell after EOF.
  it('does not accept an unfinished quoted value as an exact cell', () => {
    expect(() => parseDelimitedText('Code,Qty\n001,"20')).toThrow(SourceTextError);
    expect(() => parseDelimitedRecords('Code,Qty\n001,"20\n002,5')).toThrow(SourceTextError);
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
  it.each([
    '1,2.50',
    '12,50',
    '12,5',
    '1,2345',
    '1,234,56',
    ',250',
    '250,',
    '1,,250',
    '-12,50',
    'Rs 12,50',
  ])('refuses money %j whose comma is not thousands grouping', (raw) => {
    expect(readMoneyMinor(raw)).toBeNull();
  });

  it.each([
    ['1,250', BigInt(125000)],
    ['1,250.50', BigInt(125050)],
    ['12,345,678.9', BigInt(1234567890)],
    ['-1,250', BigInt(-125000)],
    ['Rs. 1,250', BigInt(125000)],
    ['12.50', BigInt(1250)],
  ] as const)('reads correctly grouped money %j', (raw, expected) => {
    expect(readMoneyMinor(raw)).toBe(expected);
  });

  // Pakistani exports group by lakh: 1,25,000 is one lakh twenty-five thousand.
  it.each([
    ['1,25,000', BigInt(12500000)],
    ['12,34,567.50', BigInt(123456750)],
    ['1,23,45,678', BigInt(1234567800)],
    ['-1,25,000', BigInt(-12500000)],
    ['Rs 12,34,567', BigInt(123456700)],
  ] as const)('reads lakh-grouped money %j', (raw, expected) => {
    expect(readMoneyMinor(raw)).toBe(expected);
  });

  // A zero or zero-padded first group is not grouping.
  it.each(['0,250', '01,250', '00,250', '-0,250', '001,250.50', '0,25,000', '01,25,000'])(
    'refuses money %j whose first group starts with zero',
    (raw) => {
      expect(readMoneyMinor(raw)).toBeNull();
    }
  );

  it.each(['123,45,678', '1,23,456,789', '1,2,34,567', '1,25,00', '12,34,56'])(
    'refuses money %j that mixes or breaks lakh grouping',
    (raw) => {
      expect(readMoneyMinor(raw)).toBeNull();
    }
  );

  // The quantity parser has the same independent grouping issue.
  it.each(['1,2', '12,50', '1,2345', ',100', '100,', '0,250', '01,250'])(
    'refuses quantity grouping %j',
    (raw) => {
      expect(readQuantity(raw)).toBeNull();
    }
  );

  it.each([
    ['1,250', BigInt(1250)],
    ['12,345', BigInt(12345)],
    ['1,25,000', BigInt(125000)],
  ] as const)('reads correctly grouped quantity %j', (raw, expected) => {
    expect(readQuantity(raw)).toBe(expected);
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

  // Date.UTC remaps four-digit input years 0000–0099 to 1900–1999; no medicine
  // expiry is written in the first century, so such a cell is refused, not remapped.
  it.each(['0099-01-01', '0099-01', '0000-12', '01/0099', '31-12-0050', 'Jan 0099'])(
    'does not silently remap the written four-digit year %j',
    (raw) => {
      expect(readExpiryDate(raw)).toBeNull();
    }
  );

  // Looking at only the first three letters also accepts unrecognized month words.
  it('refuses a misspelled month rather than treating its prefix as a date', () => {
    expect(readExpiryDate('Apricot 27')).toBeNull();
    expect(readExpiryDate('Decimal-27')).toBeNull();
    expect(readExpiryDate('Marching/2027')).toBeNull();
    expect(readExpiryDate('Sept 2027')?.toISOString()).toBe('2027-09-30T00:00:00.000Z');
    expect(readExpiryDate('September 2027')?.toISOString()).toBe('2027-09-30T00:00:00.000Z');
  });

  it.each([
    ['10x10', BigInt(100)],
    ['1 * 20 tabs', BigInt(20)],
    ['20 Tab’s', BigInt(20)],
    ['10.0000', BigInt(10)],
    ['9007199254740993x2', BigInt('18014398509481986')],
  ] as const)('reads pack %j without rounding', (raw, expected) => {
    expect(readPackFactor(raw)).toBe(expected);
  });

  it.each(['0', '0x20', '20x0', '-1', '1x-5', '0.00', '10.1', 'bottle', 'case of 6'])(
    'refuses uncountable pack %j',
    (raw) => expect(readPackFactor(raw)).toBeNull()
  );

  // A volume or mass is one container, not a count of units: UNIT_AMBIGUOUS upstream.
  it.each([
    '100ML',
    '100 ml',
    '60mls',
    '1L',
    '1 l',
    '1 ltr',
    '2 litre',
    '2 liters',
    '30 g',
    '30gm',
    '30 gms',
    '500 grams',
    '1kg',
    '500mg',
    '1x100ml',
    '2 x 1 L',
  ])('refuses volume or mass pack %j as a count', (raw) => expect(readPackFactor(raw)).toBeNull());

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
