import { describe, expect, it } from 'vitest';

import { excelCsvProfiler } from './excel-csv-profiler';
import { profileTable, UnrecognisedSourceError } from './profiler';
import { parseDelimitedText } from './source-values';

describe('Excel/CSV header adapter', () => {
  it('locates the complete set of fields with normalized aliases in arbitrary order', () => {
    expect(excelCsvProfiler.kind).toBe('EXCEL_CSV');
    expect(excelCsvProfiler.version).toBe('excel-csv/1');
    expect(
      excelCsvProfiler.resolveColumns({
        headers: [
          ' Balance QTY ',
          'opening balance',
          'EAN-13',
          'Item Code',
          'Vendor',
          'Exp. Dt.',
          'Lot Number',
          'Retail Price',
          'Trade Price',
          'Units per Pack',
          'Account',
          'Product Name',
          'item code description',
          'AliasName',
        ],
        rows: [],
      })
    ).toEqual({
      quantity: 0,
      balance: 1,
      barcode: 2,
      sourceKey: 3,
      supplier: 4,
      expiry: 5,
      batch: 6,
      mrp: 7,
      cost: 8,
      pack: 9,
      customer: 10,
      product: 11,
    });
  });

  it.each([
    { header: 'Medicine', field: 'product' },
    { header: 'UPC', field: 'barcode' },
    { header: 'Distributor', field: 'supplier' },
    { header: 'Client', field: 'customer' },
  ])('accepts $header alone at index zero even without rows', ({ header, field }) => {
    const table = { headers: [header], rows: [] };
    expect(excelCsvProfiler.resolveColumns(table)).toEqual({ [field]: 0 });
    expect(profileTable(excelCsvProfiler, table)).toEqual({
      columnMap: { [field]: 0 },
      quantityUnit: null,
      quantityColumn: null,
      rows: [],
      exceptions: [],
    });
  });

  it.each([
    { label: 'no headers', headers: [] },
    { label: 'only empty headers', headers: ['', ' . ', '  '] },
    { label: 'unknown headers', headers: ['Memo', 'AliasName'] },
    { label: 'serial only', headers: ['Sr. No.'] },
    {
      label: 'only supporting fields',
      headers: ['Code', 'Pack', 'Lot', 'Exp', 'MRP', 'Cost', 'Qty', 'Balance'],
    },
    {
      label: 'substring impostors',
      headers: ['Product note', 'Customer group', 'Previous supplier', 'Printed barcode'],
    },
  ])('refuses $label', ({ headers }) => {
    const table = { headers, rows: [['Synthetic value']] };
    expect(excelCsvProfiler.resolveColumns(table)).toBeNull();
    expect(() => profileTable(excelCsvProfiler, table)).toThrow(UnrecognisedSourceError);
  });

  it('uses the first alias, including at index 39, and preserves unused cells as evidence', () => {
    const headers = Array.from({ length: 39 }, (_, i) => `Note ${i}`);
    const text = [
      [
        ...headers,
        'Name',
        'Product Name',
        'PackUnits',
        'purprice',
        'saleprice',
        'Opening Quantity',
        'aliasname',
      ].join(','),
      [
        ...headers.map(() => ''),
        'Synthetic primary',
        'Synthetic alternative',
        '4',
        '1.25',
        '2.50',
        '2',
        'A-SYN',
      ].join(','),
    ].join('\n');
    const result = profileTable(excelCsvProfiler, parseDelimitedText(text), {
      quantityUnit: 'PACKS',
    });
    expect(result.columnMap).toEqual({ product: 39, pack: 41, cost: 42, mrp: 43, quantity: 44 });
    expect(result.quantityColumn).toBe('Opening Quantity');
    expect(result.rows[0]).toMatchObject({
      sourceKey: 'row:1',
      productName: 'Synthetic primary',
      quantityCanonical: BigInt(8),
      rawPayload: {
        Name: 'Synthetic primary',
        'Product Name': 'Synthetic alternative',
        aliasname: 'A-SYN',
      },
    });
  });

  it.each([
    ['0.0000', BigInt(0)],
    ['-1,234.50', BigInt(-123450)],
    ['92233720368547758.07', BigInt('9223372036854775807')],
    ['0.005', null],
    ['', null],
  ])(
    'profiles supplier balance %s without rounding or inferring missing values',
    (balance, minor) => {
      const result = profileTable(excelCsvProfiler, {
        headers: ['Vendor', 'Balance Qty', 'Closing Balance'],
        rows: [['Synthetic vendor', '99', balance]],
      });
      expect(result.columnMap).toEqual({ supplier: 0, quantity: 1, balance: 2 });
      expect(result.rows[0]).toMatchObject({
        targetModelKey: minor === null ? 'party' : 'party.balance',
        targetNaturalKey: 'party:synthetic vendor',
        balanceMinor: minor,
        quantityCanonical: null,
      });
      expect(result.exceptions).toEqual([]);
    }
  );

  it.each([
    ['2028-02', '2028-02-29'],
    ['01/12/28', '2028-12-01'],
    ['31/04/28', null],
    ['9999-12-31', '9999-12-31'],
  ])('profiles expiry %s without date rollover', (expiry, iso) => {
    const result = profileTable(excelCsvProfiler, {
      headers: ['Name', 'Lot', 'Expiry Date', 'MRP'],
      rows: [['Synthetic stock', 'SYN-BATCH', expiry, '0']],
    });
    expect(result.rows[0]?.expiryDate).toEqual(iso === null ? null : new Date(iso));
    expect(result.exceptions.map(({ bucket }) => bucket)).toEqual(
      iso === null ? ['MISSING_EXPIRY'] : []
    );
  });

  it.each([
    { text: '0', unit: 'PACKS', expected: BigInt(0) },
    { text: '-3', unit: 'UNITS', expected: BigInt(-3) },
    { text: '9223372036854775807', unit: 'PACKS', expected: BigInt('18446744073709551614') },
    { text: '0.5', unit: 'UNITS', expected: null },
    { text: '3', unit: undefined, expected: null },
  ] as const)('keeps opening quantity $text exact with unit $unit', ({ text, unit, expected }) => {
    const result = profileTable(
      excelCsvProfiler,
      {
        headers: [
          'Product name',
          'Units per pack',
          'Opening quantity',
          'Batch number',
          'Expiry',
          'MRP',
        ],
        rows: [['Synthetic stock', '2', text, 'SYN-BATCH', '2028-02', '0']],
      },
      { quantityUnit: unit }
    );
    expect(result.quantityUnit).toBe(unit ?? null);
    expect(result.quantityColumn).toBe('Opening quantity');
    expect(result.rows[0]?.quantityCanonical).toBe(expected);
    expect(result.exceptions.map(({ bucket }) => bucket)).toEqual(
      expected === null ? ['UNIT_AMBIGUOUS'] : []
    );
  });

  // buildRow keys evidence by header text, so the second identical header overwrites the first cell.
  it.fails('preserves both source cells when a spreadsheet repeats an identical header', () => {
    const result = profileTable(excelCsvProfiler, {
      headers: ['Product', 'Product'],
      rows: [['Synthetic first', 'Synthetic second']],
    });
    expect(result.rows[0]?.productName).toBe('Synthetic first');
    expect(Object.values(result.rows[0]!.rawPayload)).toEqual(
      expect.arrayContaining(['Synthetic first', 'Synthetic second'])
    );
  });
});
