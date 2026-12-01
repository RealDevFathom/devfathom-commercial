// @vitest-environment node
import { gzipSync } from 'node:zlib';
import { Workbook } from 'exceljs';
import { describe, expect, it, vi } from 'vitest';
import * as ownerUpload from './owner-import-upload';
import { OwnerImportError } from './owner-import-upload';
import {
  STAGING_MAX_FILE_BYTES,
  STAGING_MAX_ROWS,
  STAGING_MAX_XLSX_EXPANDED_BYTES,
} from './staging-input';
import { parseStagingUpload, stagingSourceBytes } from './staging-upload';

const original = Buffer.from('\uFEFFCode,Note\r\n001,"first, ""quoted""\nline"\r\n');

function encoded(bytes: Buffer) {
  return gzipSync(bytes).toString('base64');
}

async function workbookFile(fill: (workbook: Workbook) => void) {
  const workbook = new Workbook();
  fill(workbook);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function csvOfRows(count: number) {
  return Buffer.from(`Code\n${Array.from({ length: count }, (_, i) => `S-${i}\n`).join('')}`);
}

describe('staging upload transport', () => {
  it.each([undefined, 'identity', 'gzip'] as const)(
    'preserves original bytes for %j',
    (encoding) => {
      const content = encoding === 'gzip' ? encoded(original) : original.toString('base64');
      expect(stagingSourceBytes({ content, encoding })).toEqual(original);
    }
  );

  it.each(['not gzip', 'truncated'] as const)('refuses a %s gzip upload', (kind) => {
    const bytes = kind === 'truncated' ? gzipSync(original).subarray(0, -4) : original;
    const run = () => stagingSourceBytes({ content: bytes.toString('base64'), encoding: 'gzip' });
    expect(run).toThrow(OwnerImportError);
    expect(run).toThrow('The compressed upload is damaged. Choose the file again.');
  });

  it('preserves empty source bytes for the parser to refuse', async () => {
    const bytes = stagingSourceBytes({ content: encoded(Buffer.alloc(0)), encoding: 'gzip' });
    expect(bytes).toHaveLength(0);
    await expect(parseStagingUpload('synthetic.csv', bytes)).rejects.toThrow(/nonempty/);
  });

  it('accepts exactly the original file limit and refuses one byte more after gzip', () => {
    const atLimit = Buffer.alloc(STAGING_MAX_FILE_BYTES, 0x61);
    expect(
      stagingSourceBytes({ content: encoded(atLimit), encoding: 'gzip' }).equals(atLimit)
    ).toBe(true);
    for (const suffix of ['b', 'bc']) {
      expect(() =>
        stagingSourceBytes({
          content: encoded(Buffer.concat([atLimit, Buffer.from(suffix)])),
          encoding: 'gzip',
        })
      ).toThrow(/up to 8 MiB and 20,000 rows/);
    }
  });
});

describe('staging file parser', () => {
  it('keeps original text spelling through a CSV round trip', async () => {
    const bytes = stagingSourceBytes({ content: encoded(original), encoding: 'gzip' });
    await expect(parseStagingUpload('synthetic.CSV', bytes)).resolves.toEqual({
      headers: ['Code', 'Note'],
      rows: [['001', 'first, "quoted"\nline']],
    });
  });

  it('accepts exactly 20,000 data rows and refuses the next row', async () => {
    const table = await parseStagingUpload('synthetic.csv', csvOfRows(STAGING_MAX_ROWS));
    expect(table.rows).toHaveLength(STAGING_MAX_ROWS);
    expect(table.rows[0]).toEqual(['S-0']);
    expect(table.rows.at(-1)).toEqual(['S-19999']);
    await expect(
      parseStagingUpload('synthetic.csv', csvOfRows(STAGING_MAX_ROWS + 1))
    ).rejects.toThrow('Use at most 20000 data rows per file.');
  });

  it('accepts a CSV exactly at the original file limit and refuses the next byte', async () => {
    const length = STAGING_MAX_FILE_BYTES;
    const row = 'a'.repeat(500) + '\n';
    const text = 'A\n' + row.repeat(Math.floor((length - 2) / row.length));
    const atLimit = Buffer.from(text.padEnd(length, ' '));
    expect(atLimit).toHaveLength(length);
    const table = await parseStagingUpload('synthetic.csv', atLimit);
    expect(table.rows).toHaveLength(Math.floor((length - 2) / row.length));
    expect(table.rows.at(-1)).toEqual(['a'.repeat(500)]);
    await expect(
      parseStagingUpload('synthetic.csv', Buffer.concat([atLimit, Buffer.from(' ')]))
    ).rejects.toThrow(/nonempty CSV or XLSX file up to 8 MiB/);
  });

  it('allows exactly 40 unique headers, 100 characters per header and 500 per value', async () => {
    const headers = ['H'.repeat(100), ...Array.from({ length: 39 }, (_, i) => `H${i}`)];
    const row = ['v'.repeat(500), ...Array<string>(39).fill('1')];
    await expect(
      parseStagingUpload('synthetic.csv', Buffer.from(`${headers.join(',')}\n${row.join(',')}`))
    ).resolves.toEqual({ headers, rows: [row] });
  });

  it.each([
    ['wrong.xls', 'Code\n001', 'Choose a CSV or XLSX file.'],
    ['empty.csv', '', 'Upload a nonempty CSV or XLSX file'],
    ['blank.csv', '  \r\n', 'Include a header row and at least one stock row.'],
    ['header.csv', 'Code\n', 'Include a header row and at least one stock row.'],
    ['binary.csv', 'Code\nA\0', 'The CSV contains binary data.'],
    ['quote.csv', 'Code\n"001', 'CSV contains an unclosed quoted cell.'],
    ['quote.csv', 'Code\n"001"x', 'Malformed CSV quoting.'],
    ['quote.csv', 'Code\nA"B', 'Malformed CSV quoting.'],
    ['ragged.csv', 'A,B\none', 'Each row must match the headers'],
    ['ragged.csv', 'A,B\none,two,three', 'Each row must match the headers'],
    ['headers.csv', ',B\none,two', 'Use up to 40 unique, nonempty column headers.'],
    ['headers.csv', 'A,a\none,two', 'Use up to 40 unique, nonempty column headers.'],
    ['headers.csv', `${'A'.repeat(101)}\n1`, 'Use up to 40 unique, nonempty column headers.'],
    [
      'wide.csv',
      Array.from({ length: 41 }, (_, i) => `H${i}`).join(',') + '\n1',
      'Use up to 40 unique, nonempty column headers.',
    ],
    ['cell.csv', `A\n${'a'.repeat(501)}`, 'Use at most 40 columns and 500 characters per cell.'],
    ['broken.xlsx', 'not a workbook', 'Use a standard, single-volume XLSX workbook'],
  ])('refuses %s with %s', async (name, input, message) => {
    await expect(parseStagingUpload(name, Buffer.from(input))).rejects.toThrow(message);
  });

  it('uses the staging archive expansion budget when delegating XLSX parsing', async () => {
    const bytes = await workbookFile((book) => {
      book.addWorksheet('Synthetic').addRows([['Code'], ['001']]);
    });
    const parser = vi.spyOn(ownerUpload, 'parseOwnerUpload');
    try {
      await expect(parseStagingUpload('synthetic.xlsx', bytes)).resolves.toEqual({
        headers: ['Code'],
        rows: [['001']],
      });
      expect(parser).toHaveBeenCalledExactlyOnceWith('synthetic.xlsx', bytes, {
        maxBytes: STAGING_MAX_FILE_BYTES,
        maxRows: STAGING_MAX_ROWS,
        maxExpanded: STAGING_MAX_XLSX_EXPANDED_BYTES,
      });
    } finally {
      parser.mockRestore();
    }
  });

  it('refuses invalid UTF-8 instead of replacing the original byte', async () => {
    await expect(parseStagingUpload('synthetic.csv', Buffer.from([0xff]))).rejects.toThrow(
      'Save the CSV using UTF-8 encoding.'
    );
  });

  it('keeps month precision, full dates, nulls and numeric zero in XLSX', async () => {
    const bytes = await workbookFile((book) => {
      book.addWorksheet('Empty');
      const sheet = book.addWorksheet('Synthetic');
      sheet.addRow(['Code', 'Month', 'Date', 'Value', 'Note']);
      const row = sheet.addRow([
        '001',
        new Date('2028-02-01T00:00:00.000Z'),
        new Date('2028-02-29T00:00:00.000Z'),
        0,
      ]);
      row.getCell(2).numFmt = 'mmm yyyy';
      row.getCell(3).numFmt = 'yyyy-mm-dd';
    });
    await expect(parseStagingUpload('synthetic.XLSX', bytes)).resolves.toEqual({
      headers: ['Code', 'Month', 'Date', 'Value', 'Note'],
      rows: [['001', '2028-02', '2028-02-29', '0', '']],
    });
  });

  it.each([0, 2])('refuses %i populated worksheets', async (count) => {
    const bytes = await workbookFile((book) => {
      for (let i = 0; i < Math.max(1, count); i++) {
        const sheet = book.addWorksheet(`Sheet ${i}`);
        if (count) sheet.addRows([['Code'], ['001']]);
      }
    });
    await expect(parseStagingUpload('synthetic.xlsx', bytes)).rejects.toThrow(
      'Upload exactly one populated worksheet.'
    );
  });

  it.each([
    { formula: '1+1', result: 2 },
    { text: 'Synthetic', hyperlink: 'https://example.invalid/' },
    { richText: [{ text: 'Synthetic', font: { bold: true } }] },
  ])('refuses a non-plain workbook cell %j', async (value) => {
    const bytes = await workbookFile((book) => {
      book.addWorksheet('Synthetic').addRows([['Code'], [value]]);
    });
    await expect(parseStagingUpload('synthetic.xlsx', bytes)).rejects.toThrow(
      'Replace formulas, links, and rich text with plain values before uploading.'
    );
  });

  it.each([
    [20002, 1],
    [2, 41],
  ])('refuses a worksheet of %i rows and %i columns', async (row, column) => {
    const bytes = await workbookFile((book) => {
      const sheet = book.addWorksheet('Synthetic');
      sheet.getCell(1, 1).value = 'Code';
      sheet.getCell(row, column).value = '001';
    });
    await expect(parseStagingUpload('synthetic.xlsx', bytes)).rejects.toThrow(
      'Use at most 20000 rows and 40 columns.'
    );
  });
});
