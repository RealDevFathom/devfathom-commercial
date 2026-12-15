import { describe, expect, it } from 'vitest';

import {
  IMPORT_FIELDS,
  IMPORT_MAX_BYTES,
  IMPORT_MAX_ROWS,
  OPENING_TEMPLATE,
  ownerImportInput,
  ownerUploadInput,
  suggestImportMapping,
} from './owner-import-input';

const upload = { fileName: 'stock.csv', content: 'QQ==' };
const importRequest = {
  ...upload,
  branchId: 'synthetic-branch',
  stockLocationId: 'synthetic-location',
  mapping: {},
};

describe('owner upload input', () => {
  it.each([' stock.CSV ', '\tstock.XlSX\n'])(
    'trims and accepts supported file name %j',
    (fileName) => {
      expect(ownerUploadInput.parse({ ...upload, fileName })).toEqual({
        ...upload,
        fileName: fileName.trim(),
      });
    }
  );

  it('accepts a 160-character file name after trimming and refuses 161 characters', () => {
    expect(
      ownerUploadInput.parse({ ...upload, fileName: ` ${'a'.repeat(156)}.csv ` }).fileName
    ).toHaveLength(160);
    expect(
      ownerUploadInput.safeParse({ ...upload, fileName: `${'a'.repeat(157)}.csv` }).success
    ).toBe(false);
  });

  it.each(['', '   ', 'stock', 'stock.xls', 'stock.csv.bak', 'stock.xlsx.exe', 0, null, undefined])(
    'refuses invalid file name %j',
    (fileName) => {
      expect(ownerUploadInput.safeParse({ ...upload, fileName }).success).toBe(false);
    }
  );

  it.each(['QQ==', 'QUE=', '+/8A'])('accepts complete standard base64 %j', (content) => {
    expect(ownerUploadInput.parse({ ...upload, content }).content).toBe(content);
  });

  it.each([
    ['empty', ''],
    ['under four characters', 'AAA'],
    ['partial quartet', 'AAAAA'],
    ['inline padding', 'A=AA'],
    ['extra padding', 'A==='],
    ['URL-safe alphabet', 'AA-_'],
    ['internal space', 'AA A'],
    ['trailing newline', 'AAA\n'],
    ['non-string', 0],
    ['null', null],
    ['missing', undefined],
  ])('refuses %s content', (_label, content) => {
    expect(ownerUploadInput.safeParse({ ...upload, content }).success).toBe(false);
  });

  it('accepts the rounded-up encoded cap and refuses the next full quartet', () => {
    expect(IMPORT_MAX_BYTES).toBe(1_048_576);
    expect(IMPORT_MAX_ROWS).toBe(250);
    const atCap = Buffer.alloc(IMPORT_MAX_BYTES).toString('base64');
    expect(atCap.length).toBe(1_398_104);
    expect(ownerUploadInput.safeParse({ ...upload, content: atCap }).success).toBe(true);
    const overCap = Buffer.alloc(IMPORT_MAX_BYTES + 3).toString('base64');
    expect(overCap.length).toBe(atCap.length + 4);
    expect(ownerUploadInput.safeParse({ ...upload, content: overCap }).success).toBe(false);
  });

  it('refuses extra top-level fields on upload', () => {
    expect(ownerUploadInput.safeParse({ ...upload, branchId: 'synthetic-branch' }).success).toBe(
      false
    );
  });
});

describe('owner import input', () => {
  it('accepts an empty mapping for later validation against the actual file', () => {
    expect(ownerImportInput.parse(importRequest)).toEqual(importRequest);
  });

  it.each(['branchId', 'stockLocationId'] as const)(
    'enforces the %s shape and length boundaries',
    (field) => {
      for (const value of ['a', 'a'.repeat(128)]) {
        expect(ownerImportInput.parse({ ...importRequest, [field]: value })[field]).toBe(value);
      }
      for (const value of ['', 'a'.repeat(129), undefined, null, 0, -1]) {
        expect(ownerImportInput.safeParse({ ...importRequest, [field]: value }).success).toBe(
          false
        );
      }
    }
  );

  it.each(IMPORT_FIELDS.map(([field]) => field))(
    'enforces the 0–39 integer range for %s',
    (field) => {
      for (const index of [0, 39]) {
        expect(
          ownerImportInput.parse({ ...importRequest, mapping: { [field]: index } }).mapping
        ).toEqual({ [field]: index });
      }
      for (const index of [-1, 40, 0.5, '0', null, NaN, Infinity]) {
        expect(
          ownerImportInput.safeParse({ ...importRequest, mapping: { [field]: index } }).success
        ).toBe(false);
      }
    }
  );

  it.each([undefined, null, [], { unknownField: 0 }])('refuses invalid mapping %j', (mapping) => {
    expect(ownerImportInput.safeParse({ ...importRequest, mapping }).success).toBe(false);
  });

  it('retains strict upload validation and refuses an organization override', () => {
    expect(ownerImportInput.safeParse({ ...importRequest, fileName: 'stock.xls' }).success).toBe(
      false
    );
    expect(ownerImportInput.safeParse({ ...importRequest, content: 'bad' }).success).toBe(false);
    expect(
      ownerImportInput.safeParse({ ...importRequest, organizationId: 'another-org' }).success
    ).toBe(false);
  });

  it('keeps batch, expiry and variance explanation optional for legacy stock', () => {
    expect(IMPORT_FIELDS.filter(([, , required]) => !required).map(([field]) => field)).toEqual([
      'batch',
      'expiry',
      'varianceNote',
    ]);
    expect(IMPORT_FIELDS.filter(([, , required]) => required).map(([field]) => field)).toEqual([
      'sourceRef',
      'pack',
      'mrp',
      'cost',
      'expected',
      'counted',
    ]);
  });
});

describe('owner import header suggestions', () => {
  it('maps every column of the downloadable template', () => {
    const [header, trailingLine] = OPENING_TEMPLATE.split('\n');
    expect(trailingLine).toBe('');
    const columns = header!.split(',');
    expect(columns.slice(6, 8)).toEqual([
      'Single units in old system',
      'Single units counted on shelf',
    ]);
    expect(suggestImportMapping(columns)).toEqual({
      sourceRef: 0,
      pack: 1,
      batch: 2,
      expiry: 3,
      mrp: 4,
      cost: 5,
      expected: 6,
      counted: 7,
      varianceNote: 8,
    });
  });

  it('recognizes the single-unit field labels and keeps the two counts distinct', () => {
    const labels = IMPORT_FIELDS.slice(5, 8).map(([, label]) => label);
    expect(labels).toEqual([
      'Cost per single unit (PKR)',
      'Single units in your old system',
      'Single units counted on the shelf',
    ]);
    expect(suggestImportMapping(labels)).toEqual({ cost: 0, expected: 1, counted: 2 });
    expect(suggestImportMapping(['Physical count', 'Cost per single unit', 'QTY'])).toEqual({
      counted: 0,
      cost: 1,
      expected: 2,
    });
  });

  it.each([
    [
      'Source ref',
      'Barcode',
      'Batch',
      'Expiry date',
      'MRP',
      'Unit cost',
      'Expected',
      'Counted',
      'Variance note',
    ],
    [
      'ID',
      'Pack ID',
      'Batch number',
      'Expiry',
      'Printed MRP',
      'Cost',
      'Exported',
      'Physical count',
      'Variance explanation',
    ],
    [
      'CODE',
      'Pack-level ID',
      'Batch No.',
      '   Expiry-Date   ',
      'Sale price',
      'Cost / per tablet-unit (PKR)',
      'QTY',
      'Physically-counted base units',
      'variance NOTE',
    ],
    [
      'Source reference',
      'Pack barcode or pack ID',
      'Manufacturing batch',
      'expiry',
      'Source sale price',
      'Cost per base unit (PKR)',
      'Exported base units',
      'Physical count',
      'Variance explanation',
    ],
    [
      'Source ref',
      'Pack ID',
      'Batch no',
      'Expiry date',
      'Printed MRP per pack',
      'Cost per base unit',
      'Exported',
      'Counted',
      'Variance note',
    ],
  ])('recognizes legacy header spellings in row starting %s', (...headers) => {
    expect(suggestImportMapping(headers)).toEqual({
      sourceRef: 0,
      pack: 1,
      batch: 2,
      expiry: 3,
      mrp: 4,
      cost: 5,
      expected: 6,
      counted: 7,
      varianceNote: 8,
    });
  });

  it('uses the first recognized column per field and never guesses from unrelated columns', () => {
    const headers = Object.freeze([
      '',
      'Item code description',
      '  BAR-code ',
      'Pack ID',
      'QTY',
      'Expected',
      'Physical count',
    ]);
    expect(suggestImportMapping(headers)).toEqual({ pack: 2, expected: 4, counted: 6 });
    expect(suggestImportMapping([])).toEqual({});
    expect(suggestImportMapping(['', '  ', 'Unrelated', '!!!'])).toEqual({});
  });

  it('suggests the final supported column using its zero-based position', () => {
    const headers = [...Array.from({ length: 39 }, (_, index) => `Extra ${index}`), 'Barcode'];
    expect(suggestImportMapping(headers)).toEqual({ pack: 39 });
    expect(
      ownerImportInput.parse({ ...importRequest, mapping: suggestImportMapping(headers) }).mapping
    ).toEqual({ pack: 39 });
  });
});
