import { describe, expect, it } from 'vitest';
import {
  buildStarterCatalogue,
  validateStarterCatalogue,
  parseStarterCsv,
  serializeStarterCsv,
  STARTER_CSV_HEADERS,
  validateStarterRelease,
} from './starter-reference';

const sourceClass = { class: 'NARCOTICS' };
const item = {
  sourceId: '001',
  legacyCode: 'LEG-A',
  name: 'QA product A',
  packSize: 12,
  ...sourceClass,
  verifiedGeneric: null,
  manufacturerLabel: null,
  active: false,
  controlled: false,
};

function project<T extends { class: string }>(input: T) {
  const { class: sourceClass, ...fields } = input;
  return { ...fields, narcoticsClass: sourceClass === 'NARCOTICS' };
}
describe('starter reference input boundary', () => {
  it('accepts verified overlays only for the same code and name, preserving inactive and controlled status', () => {
    const other = { ...item, sourceId: '002', name: 'QA product B' };
    const result = buildStarterCatalogue(
      [other, item],
      [
        { sourceId: '001', name: item.name, verifiedGeneric: 'QA generic' },
        { sourceId: '002', name: 'QA different', verifiedGeneric: 'Wrong generic' },
        { sourceId: '003', name: item.name, verifiedGeneric: 'Wrong generic' },
      ]
    );
    expect(result.rows).toEqual([
      {
        ...project(item),
        controlled: true,
        verifiedGeneric: 'QA generic',
        fieldSource: 'verified',
      },
      { ...project(other), controlled: true, fieldSource: 'starter' },
    ]);
    expect(result.reconciliation).toEqual({ matched: 1, differentName: 1, absentCode: 1 });
  });

  it('retains explicit verified pack/label overrides with neutral verified provenance and null fallback', () => {
    const source = {
      ...item,
      name: '  QA product A  ',
      verifiedGeneric: ' Base generic ',
      manufacturerLabel: ' Base label ',
    };
    const { rows } = buildStarterCatalogue(
      [source],
      [
        {
          sourceId: item.sourceId,
          name: 'qa  product a',
          packSize: 24,
          verifiedGeneric: ' Verified generic ',
          manufacturerLabel: ' Verified label ',
        },
      ]
    );
    expect(rows[0]).toEqual({
      ...project(source),
      controlled: true,
      packSize: 24,
      verifiedGeneric: ' Verified generic ',
      manufacturerLabel: ' Verified label ',
      fieldSource: 'verified',
    });
    expect(
      buildStarterCatalogue(
        [source],
        [
          {
            sourceId: item.sourceId,
            name: source.name,
            packSize: null,
            verifiedGeneric: null,
            manufacturerLabel: null,
          },
        ]
      ).rows[0]
    ).toEqual({ ...project(source), controlled: true, fieldSource: 'starter' });
  });

  it('cleans only the literal old-code marker and blanks the source NONE generic', () => {
    const { rows } = buildStarterCatalogue(
      [
        { ...item, sourceId: '003', legacyCode: ' . ', verifiedGeneric: ' NONE ' },
        { ...item, sourceId: '001', legacyCode: ' 00(.)12 ', categoryName: ' Category ' },
        { ...item, sourceId: '002', legacyCode: '(x)' },
        { ...item, sourceId: '004', legacyCode: '' },
      ],
      []
    );
    expect(rows.map((row) => row.legacyCode)).toEqual([' 00(.)12 ', '(x)', null, null]);
    expect(rows[0]).not.toHaveProperty('categoryName');
    expect(rows[2]!.verifiedGeneric).toBeNull();
    expect(rows.every((row) => row.fieldSource === 'starter')).toBe(true);
  });

  it('rejects extra fields in either input and in the generated product', () => {
    expect(() => buildStarterCatalogue([{ ...item, stock: 1 }], [])).toThrow();
    expect(() =>
      buildStarterCatalogue([item], [{ sourceId: item.sourceId, name: item.name, supplier: 'QA' }])
    ).toThrow();
    expect(() => validateStarterCatalogue([{ ...item, price: 1 }])).toThrow();
  });

  it('refuses duplicate identities, missing required fields and raw class labels in serialized output', () => {
    expect(() => buildStarterCatalogue([item, item], [])).toThrow();
    const overlay = { sourceId: item.sourceId, name: item.name, packSize: 2 };
    expect(() => buildStarterCatalogue([item], [overlay, overlay])).toThrow();
    expect(() => validateStarterCatalogue([{ ...item, class: undefined }])).toThrow();
    expect(() => validateStarterCatalogue([item])).toThrow();
  });
});

const row = [
  '0009007199254740993',
  '00123',
  '  QA, "product"\r\nnext  ',
  '12',
  'false',
  'true',
  'true',
  ' QA generic ',
  ' QA label ',
  'verified',
];
const cell = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const csv = (values = row, headers: readonly string[] = STARTER_CSV_HEADERS) =>
  headers.join(',') + '\r\n' + values.map(cell).join(',') + '\r\n';

describe('approved starter CSV boundary', () => {
  it('preserves text identities, labels, quoting, and neutral provenance, and rejects free-text provenance', () => {
    expect(parseStarterCsv('\uFEFF' + csv())).toEqual([
      {
        sourceId: row[0],
        legacyCode: row[1],
        name: row[2],
        packSize: 12,
        active: false,
        narcoticsClass: true,
        controlled: true,
        verifiedGeneric: row[7],
        manufacturerLabel: row[8],
        fieldSource: row[9],
      },
    ]);
    const values = [...row];
    values[9] = 'operator text, without prescribed syntax';
    expect(() => parseStarterCsv(csv(values))).toThrow();
  });

  it('serializes ten exact columns with RFC quoting and no coercion of text', () => {
    const { rows } = buildStarterCatalogue(
      [
        {
          ...item,
          sourceId: '0009007199254740993',
          legacyCode: '00123',
          name: '  QA, "product"\r\nnext  ',
          categoryName: ' Category ',
        },
      ],
      [
        {
          sourceId: '0009007199254740993',
          name: 'qa, "product" next',
          verifiedGeneric: ' Verified generic ',
        },
      ]
    );
    const serialized = serializeStarterCsv(rows);
    expect(serialized).toBe(
      'source_id,legacy_code,name,pack_units,active,narcotics_class,controlled,generic_name,manufacturer_label,field_source\r\n' +
        '"0009007199254740993","00123","  QA, ""product""\r\nnext  ","12","false","true","true"," Verified generic ","","verified"\r\n'
    );
    expect(parseStarterCsv(serialized)).toEqual(rows);
    expect(
      parseStarterCsv(serializeStarterCsv(buildStarterCatalogue([item], []).rows))[0]
    ).not.toHaveProperty('categoryName');
  });

  it('accepts missing optional pack and labels', () => {
    const values = [...row];
    for (const i of [1, 3, 7, 8]) values[i] = '';
    values[5] = 'false';
    expect(parseStarterCsv(csv(values))[0]).toMatchObject({
      packSize: null,
      legacyCode: null,
      narcoticsClass: false,
      verifiedGeneric: null,
      manufacturerLabel: null,
      fieldSource: values[9],
    });
  });

  it('rejects header additions, removals, duplicates, reordering and whitespace', () => {
    for (const headers of [
      STARTER_CSV_HEADERS.slice(1),
      [...STARTER_CSV_HEADERS, 'price'],
      [...STARTER_CSV_HEADERS].reverse(),
      STARTER_CSV_HEADERS.map(() => 'source_id'),
      STARTER_CSV_HEADERS.map((h) => ' ' + h),
    ]) {
      expect(() => parseStarterCsv(csv(row, headers))).toThrow(/headers/);
    }
  });

  it('rejects bad types, invalid narcotics flags, missing required values and ragged rows', () => {
    for (const [index, value] of [
      [0, ''],
      [2, ' '],
      [3, '0'],
      [3, '-1'],
      [3, '1.5'],
      [3, '1e2'],
      [3, '2147483648'],
      [4, '1'],
      [4, 'TRUE'],
      [5, 'bad'],
      [6, 'no'],
      [9, ' '],
    ] as const) {
      const values = [...row];
      values[index] = value;
      expect(() => parseStarterCsv(csv(values))).toThrow();
    }
    expect(() => parseStarterCsv(csv(row.slice(1)))).toThrow();
    expect(() => parseStarterCsv(csv([...row, 'extra']))).toThrow();
    expect(() => parseStarterCsv(STARTER_CSV_HEADERS.join(',') + '\n')).toThrow();
  });

  it('rejects duplicate IDs, malformed quoting, binary data and JSON', () => {
    const body = row.map(cell).join(',');
    for (const text of [
      csv() + body,
      csv().replace('"12"', '"12"x'),
      csv().slice(0, -3),
      csv() + '\0',
      'null',
      '[]',
    ]) {
      expect(() => parseStarterCsv(text)).toThrow();
    }
  });

  it('refuses incomplete release counts', () => {
    expect(() => validateStarterRelease(parseStarterCsv(csv()))).toThrow(/counts differ/);
  });
});

it('drops free-text classifications, retaining category-only narcotics for review without escalation', () => {
  const source = { ...item, class: 'Synthetic Distributor', categoryName: 'NARCOTICS' };
  const [r] = buildStarterCatalogue([source], []).rows;
  expect(r).toMatchObject({ narcoticsClass: true, controlled: false, fieldSource: 'starter' });
  expect(serializeStarterCsv([r!])).not.toContain(source.class);
  for (const v of [
    'Synthetic Distributors',
    'QA Enterprises',
    'Mr Example',
    'Price band 10-50',
    'V4',
    'Abuzar',
    'QA@example.test',
  ]) {
    for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      const cells = [...row];
      cells[index] = v;
      expect(() => parseStarterCsv(csv(cells))).toThrow();
    }
  }
});

it('rejects a removed source class label reappearing as a product or manufacturer even without a title', () => {
  const source = { ...item, class: 'Example Surname' };
  for (const key of ['name', 'manufacturerLabel', 'legacyCode', 'verifiedGeneric']) {
    expect(() =>
      buildStarterCatalogue([source, { ...item, sourceId: '002', [key]: ' example  SURNAME ' }], [])
    ).toThrow(/excluded class label/);
  }
});

it('keeps medicine release abbreviations while rejecting titled personal names', () => {
  for (const name of ['Synthetic Tablet MR', 'Synthetic DR', 'Synthetic MS']) {
    const cells = [...row];
    cells[2] = name;
    expect(parseStarterCsv(csv(cells))[0]!.name).toBe(name);
  }
  for (const value of ['Mr Example', 'Dr. Synthetic', '12 to 25', 'Rs. 23', 'QA Agencies']) {
    const cells = [...row];
    cells[2] = value;
    expect(() => parseStarterCsv(csv(cells))).toThrow();
  }
});
