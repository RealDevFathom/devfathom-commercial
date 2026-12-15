import { describe, expect, it } from 'vitest';

import { ABUZAR_COLUMN_MAP, abuzarProfiler } from './abuzar-profiler';
import { profileTable, UnrecognisedSourceError } from './profiler';
import { parseDelimitedText } from './source-values';

describe('Abuzar export adapter', () => {
  it('maps every documented header in the input order, ignoring spelling punctuation and unknown columns', () => {
    expect(ABUZAR_COLUMN_MAP).toEqual({
      ITEM_CODE: 'sourceKey',
      ITEM_NAME: 'product',
      PACKING: 'pack',
      BAR_CODE: 'barcode',
      BATCH_NO: 'batch',
      EXPIRY: 'expiry',
      'M.R.P.': 'mrp',
      'T.P.': 'cost',
      QTY: 'quantity',
      SUPPLIER: 'supplier',
      PARTY_BALANCE: 'balance',
    });
    expect(abuzarProfiler).toMatchObject({ kind: 'ABUZAR', version: 'abuzar/1-unconfirmed' });
    expect(
      abuzarProfiler.resolveColumns({
        headers: [
          ' m.r.p ',
          'item name',
          'NOTES',
          ' PARTY-BALANCE ',
          'bar-code',
          'Qty',
          'EXPIRY',
          'ITEM.CODE',
          'batch no',
          'Supplier',
          't_p',
          'Packing',
        ],
        rows: [],
      })
    ).toEqual({
      mrp: 0,
      product: 1,
      balance: 3,
      barcode: 4,
      quantity: 5,
      expiry: 6,
      sourceKey: 7,
      batch: 8,
      supplier: 9,
      cost: 10,
      pack: 11,
    });
  });

  it.each([
    { headers: [], label: 'no header' },
    { headers: ['ITEM_NAME', 'QTY'], label: 'no item code' },
    { headers: ['ITEM_CODE', 'QTY'], label: 'no item name' },
    { headers: ['ITEM_CODE_OLD', 'ITEM_NAME_NEW'], label: 'substring impostors' },
    { headers: ['Code', 'Product'], label: 'generic CSV identities' },
  ])('refuses $label even if the row looks like stock', ({ headers }) => {
    const table = { headers, rows: [['SYN-01', 'Synthetic stock', '20']] };
    expect(abuzarProfiler.resolveColumns(table)).toBeNull();
    expect(() => profileTable(abuzarProfiler, table)).toThrow(UnrecognisedSourceError);
  });

  it('accepts identity-only headers at index zero and keeps the first normalized match', () => {
    const table = {
      headers: ['Item-Code', 'ITEM_CODE', 'Item.Name', 'ITEM_NAME', 'MRP', 'M.R.P.'],
      rows: [],
    };
    expect(abuzarProfiler.resolveColumns(table)).toEqual({ sourceKey: 0, product: 2, mrp: 4 });
    expect(profileTable(abuzarProfiler, { headers: ['ITEM_NAME', 'ITEM_CODE'], rows: [] })).toEqual(
      {
        columnMap: { product: 0, sourceKey: 1 },
        quantityUnit: null,
        quantityColumn: null,
        rows: [],
        exceptions: [],
      }
    );
  });

  it('uses the last recognized column after unrelated columns and accepts absent optional cells', () => {
    const headers = [
      'ITEM_CODE',
      ...Array.from({ length: 38 }, (_, i) => `Unused ${i}`),
      'ITEM_NAME',
    ];
    expect(abuzarProfiler.resolveColumns({ headers, rows: [] })).toEqual({
      sourceKey: 0,
      product: 39,
    });
    const result = profileTable(abuzarProfiler, {
      headers: ['ITEM_CODE', 'ITEM_NAME'],
      rows: [['', 'Synthetic stock']],
    });
    expect(result.rows[0]).toMatchObject({
      sourceKey: 'row:1',
      rowNumber: 1,
      productName: 'Synthetic stock',
      quantityCanonical: null,
      batchNumber: null,
      expiryDate: null,
      mrpMinor: null,
    });
    expect(
      result.exceptions.map(({ rowIndex, bucket, severity }) => ({ rowIndex, bucket, severity }))
    ).toEqual([
      { rowIndex: 0, bucket: 'MISSING_BATCH', severity: 'BLOCKING' },
      { rowIndex: 0, bucket: 'MISSING_EXPIRY', severity: 'BLOCKING' },
      { rowIndex: 0, bucket: 'MISSING_MRP', severity: 'BLOCKING' },
    ]);
  });

  it('profiles synthetic TSV with day-first expiry, pack prices and exact canonical units', () => {
    const table = parseDelimitedText(
      [
        '\uFEFFITEM_CODE\tITEM_NAME\tPACKING\tBAR_CODE\tBATCH_NO\tEXPIRY\tM.R.P.\tT.P.\tQTY\tSUPPLIER\tPARTY_BALANCE\tMEMO',
        '0007\t"Synthetic, stock"\t2x5\t000123\tSYN-A\t03/04/28\t125.2500\t57.05\t2\tSynthetic vendor\t-3.50\tKeep me',
      ].join('\r\n')
    );
    const result = profileTable(abuzarProfiler, table, { quantityUnit: 'PACKS' });
    expect(result.quantityColumn).toBe('QTY');
    expect(result.exceptions).toEqual([]);
    expect(result.rows).toMatchObject([
      {
        sourceKey: '0007',
        rowNumber: 1,
        targetModelKey: 'med.product',
        targetNaturalKey: 'med.barcode:000123',
        productName: 'Synthetic, stock',
        packLabel: '2x5',
        packFactor: BigInt(10),
        barcode: '000123',
        batchNumber: 'SYN-A',
        expiryDate: new Date('2028-04-03T00:00:00.000Z'),
        mrpMinor: BigInt(12525),
        costMinor: BigInt(5705),
        quantityCanonical: BigInt(20),
        supplierName: 'Synthetic vendor',
        balanceMinor: BigInt(-350),
        rawPayload: { MEMO: 'Keep me', 'M.R.P.': '125.2500' },
      },
    ]);
  });

  it.each([
    ['0', '0', '0', '2028-02', BigInt(0), BigInt(0), BigInt(0), '2028-02-29', []],
    ['-1.25', '-2.00', '-3', '12/99', BigInt(-125), BigInt(-200), BigInt(-30), '2099-12-31', []],
    [
      '92233720368547758.07',
      '0.01',
      '9223372036854775807',
      '9999-12-31',
      BigInt('9223372036854775807'),
      BigInt(1),
      BigInt('92233720368547758070'),
      '9999-12-31',
      [],
    ],
    [
      '1.001',
      '2.005',
      '1.5',
      '29/02/27',
      null,
      null,
      null,
      null,
      ['MISSING_EXPIRY', 'MISSING_MRP', 'UNIT_AMBIGUOUS'],
    ],
  ] as const)(
    'keeps MRP %s, cost %s, quantity %s and expiry %s exact',
    (mrp, cost, quantity, expiry, mrpMinor, costMinor, quantityCanonical, iso, buckets) => {
      const result = profileTable(
        abuzarProfiler,
        {
          headers: [
            'ITEM_CODE',
            'ITEM_NAME',
            'BATCH_NO',
            'M.R.P.',
            'T.P.',
            'QTY',
            'EXPIRY',
            'PACKING',
          ],
          rows: [['SYN-01', 'Synthetic stock', 'SYN-BATCH', mrp, cost, quantity, expiry, '10']],
        },
        { quantityUnit: 'PACKS' }
      );
      expect(result.rows[0]).toMatchObject({
        mrpMinor,
        costMinor,
        quantityCanonical,
        expiryDate: iso === null ? null : new Date(iso),
      });
      expect(result.exceptions.map(({ bucket }) => bucket)).toEqual(buckets);
    }
  );
});
