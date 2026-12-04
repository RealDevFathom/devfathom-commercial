// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { importedTradeSchema, readImportedTrade } from './imported-trade';
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));
const file = {
  version: 1,
  organizationId: 'synthetic-org',
  branchId: 'synthetic-branch',
  lastImportedDay: '2026-11-30',
  days: [{ date: '2026-11-30', salesMinor: 1000, refundsMinor: 25 }],
};
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
function configure() {
  vi.stubEnv('PHARMACY_IMPORTED_TRADE_FILE', '/synthetic/private.json');
  vi.stubEnv('PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID', file.organizationId);
  vi.stubEnv('PHARMACY_IMPORTED_TRADE_BRANCH_ID', file.branchId);
}
describe('private imported trade boundary', () => {
  it('requires opt in and an independently admitted organization and branch before reading', async () => {
    vi.stubEnv('PHARMACY_IMPORTED_TRADE_FILE', '');
    expect(await readImportedTrade(file.organizationId, [file.branchId])).toBeNull();
    configure();
    expect(await readImportedTrade('other-org', [file.branchId])).toBeNull();
    expect(await readImportedTrade(file.organizationId, ['unassigned'])).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });
  it('reads bound summaries only; scope mismatches and malformed content fail closed without leaking the path', async () => {
    configure();
    vi.mocked(readFile).mockResolvedValue(JSON.stringify(file));
    expect(await readImportedTrade(file.organizationId, [file.branchId])).toEqual(file);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ ...file, organizationId: 'other' }));
    await expect(readImportedTrade(file.organizationId, [file.branchId])).rejects.toThrow(
      'Imported sales history could not be loaded'
    );
  });
  it.each(['{', JSON.stringify({ days: [] })])(
    'returns a plain precondition error for malformed summaries',
    async (content) => {
      configure();
      vi.mocked(readFile).mockResolvedValue(content);
      await expect(readImportedTrade(file.organizationId, [file.branchId])).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message:
          'Imported sales history could not be loaded. Ask an administrator to check the import file.',
      });
    }
  );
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
