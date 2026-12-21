// @vitest-environment node
import { mkdtemp, open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { importedTradeSchema, readImportedTrade, readImportedTradeWindow } from './imported-trade';

vi.mock(import('node:fs/promises'), async (original) => {
  const fs = await original();
  return { ...fs, open: vi.fn(fs.open) };
});

const early = { date: '2026-11-01', salesMinor: 500, refundsMinor: 0 };
const first = { date: '2026-11-10', salesMinor: 1000, refundsMinor: 25 };
const last = { date: '2026-11-20', salesMinor: 300, refundsMinor: 10 };
const late = { date: '2026-11-30', salesMinor: 200, refundsMinor: 0 };
const file = {
  version: 1,
  organizationId: 'synthetic-org',
  branchId: 'synthetic-branch',
  lastImportedDay: late.date,
  days: [early, first, last, late],
};
const period = { first: first.date, last: last.date };
const read = (window?: typeof period) =>
  readImportedTrade(file.organizationId, [file.branchId], window);
const unavailable = {
  code: 'PRECONDITION_FAILED',
  message:
    'Imported sales history could not be loaded. Ask an administrator to check the import file.',
};

describe('private imported trade boundary', () => {
  let path: string;
  beforeEach(async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'dashboard-trade-'));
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

  it('requires opt in and an independently admitted organization and branch before reading', async () => {
    vi.mocked(open).mockClear();
    expect(await readImportedTrade('other-org', [file.branchId], period)).toBeNull();
    expect(await readImportedTrade(file.organizationId, ['unassigned'], period)).toBeNull();
    vi.stubEnv('PHARMACY_IMPORTED_TRADE_FILE', '');
    expect(await read()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    '{',
    JSON.stringify({ days: [] }),
    JSON.stringify({ ...file, organizationId: 'other' }),
    JSON.stringify({ ...file, branchId: 'other' }),
  ])(
    'fails closed for malformed or mismatched summaries without leaking the path',
    async (content) => {
      await writeFile(path, content);
      await expect(read()).rejects.toMatchObject(unavailable);
    }
  );

  it('shares the dashboard archive with concurrent visual reports and isolates inclusive slices', async () => {
    await writeFile(path, JSON.stringify({ ...file, days: [last, early, late, first] }));
    const parse = vi.spyOn(importedTradeSchema, 'parse');
    const [dashboard, report, gap] = await Promise.all([
      read(period),
      readImportedTradeWindow(file.organizationId, [
        { id: file.branchId, first: early.date, last: first.date },
      ]),
      read({ first: '2026-11-11', last: '2026-11-19' }),
    ]);
    expect(dashboard).toEqual({ ...file, days: [first, last] });
    expect(gap).toEqual({ ...file, days: [] });
    dashboard!.days[0]!.salesMinor = 0;
    dashboard!.days.pop();
    dashboard!.lastImportedDay = first.date;
    expect(report?.days).toEqual([early, first]);
    const full = await read();
    expect(full).toEqual(file);
    full!.days[1]!.salesMinor = 0;
    full!.days.pop();
    expect(await read()).toEqual(file);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('refreshes the dashboard archive after replacement and fails closed after removal', async () => {
    expect(await read()).toEqual(file);
    const revised = { ...first, salesMinor: 2000 };
    await writeFile(
      path + '.next',
      JSON.stringify({ ...file, days: [early, revised, last, late] })
    );
    await rename(path + '.next', path);
    expect((await read(period))?.days).toEqual([revised, last]);
    await unlink(path);
    await expect(read(period)).rejects.toMatchObject(unavailable);
  });

  it('limits dashboard archive windows to 366 inclusive days in calendar order', async () => {
    const since = (start: string) => read({ first: start, last: late.date });
    expect(await since('2025-11-30')).toEqual(file);
    await expect(since('2025-11-29')).rejects.toMatchObject(unavailable);
    await expect(since('2026-02-29')).rejects.toMatchObject(unavailable);
    await expect(since('2026-12-01')).rejects.toMatchObject(unavailable);
  });

  it('rejects duplicate dates, post-cutover dates, fractions, unsafe amounts and untrusted extra metrics', () => {
    for (const data of [
      { ...file, days: [...file.days, ...file.days] },
      { ...file, lastImportedDay: '2026-11-29' },
      { ...file, days: [{ ...file.days[0], salesMinor: 1.5 }] },
      { ...file, days: [{ ...file.days[0], salesMinor: Number.MAX_SAFE_INTEGER + 1 }] },
      { ...file, days: [{ ...file.days[0], marginMinor: 200 }] },
    ])
      expect(importedTradeSchema.safeParse(data).success).toBe(false);
  });
});
