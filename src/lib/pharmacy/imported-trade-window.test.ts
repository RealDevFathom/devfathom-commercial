// @vitest-environment node
import { mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { importedTradeSchema, readImportedTradeWindow, type ImportedTrade } from './imported-trade';

const earliest = { date: '2026-11-01', salesMinor: 100, refundsMinor: 0 };
const first = { date: '2026-11-10', salesMinor: 1200, refundsMinor: 20 };
const last = { date: '2026-11-18', salesMinor: 0, refundsMinor: 19 };
const later = { date: '2026-11-25', salesMinor: 400, refundsMinor: 10 };
const file: ImportedTrade = {
  version: 1,
  organizationId: 'synthetic-org',
  branchId: 'synthetic-branch',
  lastImportedDay: '2026-11-30',
  days: [last, later, earliest, first],
};
const coverage = { from: earliest.date, to: file.lastImportedDay };
const other = { id: 'other-branch', first: coverage.from, last: coverage.to };
const selected = { id: file.branchId, first: first.date, last: last.date };
const windows = [other, selected] as const;
const read = () => readImportedTradeWindow(file.organizationId, windows);
const unavailable = {
  code: 'PRECONDITION_FAILED',
  message:
    'Imported sales history could not be loaded. Ask an administrator to check the import file.',
};

describe('readImportedTradeWindow', () => {
  let path: string;
  beforeEach(async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'imported-trade-window-'));
    onTestFinished(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    });
    path = join(dir, 'summary.json');
    vi.stubEnv('PHARMACY_IMPORTED_TRADE_FILE', path);
    vi.stubEnv('PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID', file.organizationId);
    vi.stubEnv('PHARMACY_IMPORTED_TRADE_BRANCH_ID', file.branchId);
    await writeFile(path, JSON.stringify(file));
  });

  it('parses once for different windows and returns isolated, sorted inclusive slices with full coverage', async () => {
    const parse = vi.spyOn(importedTradeSchema, 'parse');
    const [result, gap] = await Promise.all([
      read(),
      readImportedTradeWindow(file.organizationId, [
        { ...selected, first: '2026-11-11', last: '2026-11-17' },
      ]),
    ]);
    expect(result).toEqual({ days: [first, last], coverage });
    expect(gap).toEqual({ days: [], coverage });

    result!.days[0]!.salesMinor = 0;
    result!.days.pop();
    result!.coverage!.from = first.date;
    expect(await read()).toEqual({ days: [first, last], coverage });
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('accepts 366 inclusive days and rejects longer, reversed or invalid dates', async () => {
    const since = (start: string) =>
      readImportedTradeWindow(file.organizationId, [
        { id: file.branchId, first: start, last: '2026-11-30' },
      ]);
    expect(await since('2025-11-30')).toEqual({ days: [earliest, first, last, later], coverage });
    await expect(since('2025-11-29')).rejects.toMatchObject(unavailable);
    await expect(since('2026-12-01')).rejects.toMatchObject(unavailable);
    await expect(since('2026-02-29')).rejects.toMatchObject(unavailable);
  });

  it('refreshes a same-size replacement and never falls back to cached data for missing or invalid files', async () => {
    expect(await read()).toEqual({ days: [first, last], coverage });
    const revised = { ...first, salesMinor: 3500 };
    const replacement = path + '.next';
    await writeFile(
      replacement,
      JSON.stringify({ ...file, days: [last, later, earliest, revised] })
    );
    await rename(replacement, path);
    expect(await read()).toEqual({ days: [revised, last], coverage });

    await unlink(path);
    await expect(read()).rejects.toMatchObject(unavailable);
    await writeFile(path, JSON.stringify(file));
    expect(await read()).toEqual({ days: [first, last], coverage });
    await writeFile(path, JSON.stringify({ ...file, days: [first, first] }));
    await expect(read()).rejects.toMatchObject(unavailable);
  });

  it('rechecks the caller and configured scope before serving a cached summary', async () => {
    expect(await read()).toEqual({ days: [first, last], coverage });
    expect(await readImportedTradeWindow('other-org', windows)).toBeNull();
    expect(await readImportedTradeWindow(file.organizationId, [other])).toBeNull();

    vi.stubEnv('PHARMACY_IMPORTED_TRADE_BRANCH_ID', other.id);
    await expect(read()).rejects.toMatchObject(unavailable);
    vi.stubEnv('PHARMACY_IMPORTED_TRADE_BRANCH_ID', file.branchId);
    expect(await read()).toEqual({ days: [first, last], coverage });
    vi.stubEnv('PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID', 'other-org');
    expect(await read()).toBeNull();
    await expect(readImportedTradeWindow('other-org', windows)).rejects.toMatchObject(unavailable);
  });
});
