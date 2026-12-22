// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { appendLegalHoldEvent } from '@/server/routers/pharmacy-safety';

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));

const fixture = 'legal_hold_race_' + randomUUID().replaceAll('-', '');
const hold = {
  holdKey: 'race-hold',
  recordClass: 'FISCAL' as const,
  recordId: fixture + '_sale',
  kind: 'PLACED' as const,
  reason: 'Concurrent identical request',
};

// Each request commits its own transaction. The rows are append-only and belong to a
// random tenant id, so they never meet another suite's data.
describe.skipIf(!process.env.TEST_DATABASE_URL)('legal hold concurrency', () => {
  it('two concurrent identical requests write one row', async () => {
    vi.stubEnv('DATABASE_URL', process.env.TEST_DATABASE_URL!);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() =>
        withTenantDb(fixture, (tx) => appendLegalHoldEvent(tx, fixture, 'actor', hold))
      )
    );
    expect(new Set(results.map((row) => row.id)).size).toBe(1);
    const rows = await withTenantDb(fixture, (tx) => tx.pharmacyLegalHoldEvent.findMany());
    expect(rows).toHaveLength(1);
  });
});
