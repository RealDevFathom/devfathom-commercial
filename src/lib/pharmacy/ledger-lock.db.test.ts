import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { lockPharmacyLedgerScope } from './ledger-lock';

const url = process.env.TEST_DATABASE_URL;

type LedgerScope = Parameters<typeof lockPharmacyLedgerScope>[1];

function tryLock(db: ScopedDb, scope: LedgerScope, mode: 'shared' | 'exclusive') {
  // Independent oracle for the hash input so key regressions cannot affect both sides.
  const key = `pharmacy-ledger:${scope.organizationId}:${scope.branchId}`;
  return db.$queryRaw<Array<{ available: boolean }>>(
    mode === 'shared'
      ? Prisma.sql`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS available`
      : Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS available`
  );
}

describe.skipIf(!url)('pharmacy ledger locks on restricted PostgreSQL', () => {
  let previousDatabaseUrl: string | undefined;

  beforeAll(() => {
    previousDatabaseUrl = process.env.DATABASE_URL;
    if (url) process.env.DATABASE_URL = url;
  });

  afterAll(() => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  it.each([
    { holder: 'exclusive', contender: 'exclusive', available: false },
    { holder: 'exclusive', contender: 'shared', available: false },
    { holder: 'shared', contender: 'exclusive', available: false },
    { holder: 'shared', contender: 'shared', available: true },
  ] as const)(
    '$holder holder versus $contender contender',
    async ({ holder, contender, available }) => {
      const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
      const scope = { organizationId: `org_${randomUUID()}`, branchId: 'branch-main' };
      const sibling = { ...scope, branchId: 'branch-sibling' };
      const foreign = { ...scope, organizationId: `org_${randomUUID()}` };
      const run = <T>(organizationId: string, fn: (db: ScopedDb) => Promise<T>) =>
        withTenantDb(organizationId, fn, { skipDrain: true });
      const probe = (target: LedgerScope, mode = contender) =>
        run(target.organizationId, (db) => tryLock(db, target, mode));

      // No delays or blocking contenders: probe while the holder is demonstrably in its transaction.
      await run(scope.organizationId, async (db) => {
        expect(
          await db.$queryRaw`
        SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = current_user
      `
        ).toEqual([{ rolsuper: false, rolbypassrls: false, rolcanlogin: true }]);
        await lockPharmacyLedgerScope(db, scope, holder);
        await expect(probe(scope)).resolves.toEqual([{ available }]);
        await expect(probe(sibling, 'exclusive')).resolves.toEqual([{ available: true }]);
        await expect(probe(foreign, 'exclusive')).resolves.toEqual([{ available: true }]);
      });
      await expect(probe(scope, 'exclusive')).resolves.toEqual([{ available: true }]);
    }
  );
});
