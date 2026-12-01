// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  parseStarterCsv,
  serializeStarterCsv,
  validateStarterRelease,
} from '../src/lib/pharmacy/migration/starter-reference';
it('ships the exact sanitized serialization with valid contents and release counts', () => {
  const bytes = readFileSync('src/lib/pharmacy/migration/starter-products.csv');
  const rows = parseStarterCsv(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  expect(validateStarterRelease(rows).products).toBe(26054);
  expect(rows.filter((row) => row.narcoticsClass && !row.controlled)).toHaveLength(23);
  expect(bytes.equals(Buffer.from(serializeStarterCsv(rows)))).toBe(true);
});
