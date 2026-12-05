import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { growthReceiptMoney, readGrowthSandboxDiagnostic } from './growth-evidence';

const scope = {
  organizationId: 'synthetic-business',
  branchId: 'synthetic-branch',
  actorId: 'synthetic-actor',
  timezone: 'Etc/UTC',
};
const cutoff = new Date('2027-01-10T09:00:00.001Z');
const admittedUrl = 'postgresql://local_fixture@127.0.0.1:55625/growth_test';
const identity = { port: 55625, database: 'growth_test' };
const row = {
  receiptId: 'synthetic-receipt',
  campaignId: 'synthetic-campaign',
  captureId: 'synthetic-capture',
  salesMinor: '9007199254740993',
  marginMinor: '-1',
};

function fixture(
  identities: { port: number | null; database: string }[] = [identity],
  rows: (typeof row)[] = []
) {
  vi.stubEnv('PHARMACY_MARKETING_DB_ADMITTED', 'true');
  vi.stubEnv('PHARMACY_MARKETING_TEST_RUNTIME_DATABASE_URL', admittedUrl);
  const queryRaw = vi
    .fn<(sql: Prisma.Sql) => Promise<unknown[]>>()
    .mockResolvedValueOnce(identities)
    .mockResolvedValueOnce(rows);
  return { db: { $queryRaw: queryRaw } as unknown as ScopedDb, queryRaw };
}

afterEach(() => vi.unstubAllEnvs());

describe('readGrowthSandboxDiagnostic', () => {
  it.each([
    ['missing admission flag', undefined, admittedUrl],
    ['non-true flag', 'false', admittedUrl],
    ['missing URL', 'true', undefined],
    ['wrong host', 'true', 'postgresql://local_fixture@localhost:55625/growth_test'],
    ['wrong port', 'true', 'postgresql://local_fixture@127.0.0.1:55626/growth_test'],
  ])('refuses %s before querying', async (_label, admitted, url) => {
    const { db, queryRaw } = fixture();
    vi.stubEnv('PHARMACY_MARKETING_DB_ADMITTED', admitted);
    vi.stubEnv('PHARMACY_MARKETING_TEST_RUNTIME_DATABASE_URL', url);
    await expect(readGrowthSandboxDiagnostic(db, scope, 'insight', cutoff)).rejects.toThrow(
      'Synthetic DB55625 admission required.'
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('refuses an unparseable admission URL without a database read', async () => {
    const { db, queryRaw } = fixture();
    vi.stubEnv('PHARMACY_MARKETING_TEST_RUNTIME_DATABASE_URL', 'not a URL');
    await expect(readGrowthSandboxDiagnostic(db, scope, 'insight', cutoff)).rejects.toThrow(
      TypeError
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['no identity', []],
    ['no TCP port', [{ ...identity, port: null }]],
    ['wrong server port', [{ ...identity, port: 5432 }]],
    ['wrong database name', [{ ...identity, database: 'other_test' }]],
  ] as const)('refuses %s before reading evidence', async (_label, identities) => {
    const { db, queryRaw } = fixture([...identities]);
    await expect(readGrowthSandboxDiagnostic(db, scope, 'insight', cutoff)).rejects.toThrow(
      'Synthetic database mismatch.'
    );
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(queryRaw.mock.calls[0]?.[0].sql).toBe(
      'SELECT inet_server_port() AS port, current_database() AS database'
    );
  });

  it.each([0, 1, 5000])(
    'returns %i rows without rounding signed minor-unit strings',
    async (length) => {
      const rows = Array.from({ length }, (_, i) => ({
        ...row,
        receiptId: `synthetic-receipt-${i}`,
      }));
      const { db, queryRaw } = fixture([identity], rows);
      const result = await readGrowthSandboxDiagnostic(db, scope, 'synthetic-insight', cutoff);
      expect(result).toEqual({
        environment: 'TEST_SANDBOX',
        method: 'SYNTHETIC_SANDBOX_RECEIPT_FINANCE_V1',
        observational: true,
        messageCostMinor: null,
        rows,
      });
      expect(queryRaw).toHaveBeenCalledTimes(2);
      const evidence = queryRaw.mock.calls[1]![0];
      expect(evidence.values).toEqual([
        'synthetic-insight',
        cutoff,
        cutoff,
        ...growthReceiptMoney(cutoff).values,
        scope.organizationId,
        scope.branchId,
        cutoff,
      ]);
      expect(evidence.sql).toMatch(/WHERE s\."organizationId"=\? AND s\."branchId"=\?/);
      expect(evidence.sql).toContain('ORDER BY s.id LIMIT 5001');
    }
  );

  it('refuses the first result count beyond the diagnostic maximum', async () => {
    const { db } = fixture(
      [identity],
      Array.from({ length: 5001 }, () => row)
    );
    await expect(readGrowthSandboxDiagnostic(db, scope, 'insight', cutoff)).rejects.toThrow(
      'Narrow diagnostic scope.'
    );
  });
});

describe('growthReceiptMoney', () => {
  it('binds one precise cutoff to every posting, return and hold check', () => {
    const sql = growthReceiptMoney(cutoff);
    expect(sql.values).toEqual(Array.from({ length: 7 }, () => cutoff));
    expect(sql.sql.match(/"(?:createdAt|occurredAt)"\s*<\s*\?/g)).toHaveLength(7);
  });
});
