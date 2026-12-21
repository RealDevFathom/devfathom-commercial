/**
 * @vitest-environment node
 *
 * DEV-1073 + DEV-1056 pattern: provider refund attempts and the purge of a closed business,
 * against a REAL PostgreSQL as the restricted runtime role (NOSUPERUSER, NOBYPASSRLS) with row
 * level security on.
 *
 * `pharmacy_provider_refund_attempts` is never deleted, and its policy let the platform control
 * plane write as well as read. The retention worker deletes a tenant table by table inside the
 * platform control plane's transaction, so without an exception the purge of a business that ever
 * had a provider refund would fail on this table and on every row it references.
 *
 *   - inside the purge of a business (the worker's own context and statement), that business's
 *     attempts are deleted, and another business's are untouched;
 *   - a tenant can neither delete nor update a deleted-by-purge row, not even by naming its own purge;
 *   - a tenant cannot reach another business's rows at all;
 *   - the control plane deletes nothing outside the purge of the row's own tenant;
 *   - the control plane cannot INSERT an attempt, and the tenant's own INSERT still works.
 *
 * Skipped unless TEST_DATABASE_URL names the runtime role on a migrated disposable database.
 */
import { randomBytes } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '@/generated/prisma/client';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

// `@/lib/db` reads DATABASE_URL when its module is evaluated, so this must happen before the
// dynamic imports in `beforeAll`.
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({
  db: new PrismaClient({
    adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL, max: 10 }),
    log: ['error'],
  }),
}));
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const suffix = randomBytes(6).toString('hex');
const PURGED_ORG = `dev1073_purge_${suffix}`;
const LIVE_ORG = `dev1073_live_${suffix}`;
const NEVER_DELETED = /pharmacy provider refund attempts are never deleted/;

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;

let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

const ids = (organizationId: string) => ({
  branch: `branch_${organizationId}`,
  actor: `actor_${organizationId}`,
  sale: `sale_${organizationId}`,
  tender: `tender_${organizationId}`,
  attempt: `attempt_${organizationId}`,
});

/** A pharmacy with one card tender and one provider refund attempt waiting for a person. */
async function seedTenantWithAttempt(organizationId: string) {
  const { branch, actor, sale, tender, attempt } = ids(organizationId);
  await withPlatformDb((db) =>
    db.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, $1, $1, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      organizationId
    )
  );
  await withTenantDb(
    organizationId,
    async (db) => {
      await db.$executeRawUnsafe(
        `INSERT INTO pharmacy_branches (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
         VALUES ($1, $2, 'MAIN', 'Main', 'Test', 'Lahore', 'PB', now())`,
        branch,
        organizationId
      );
      await db.$executeRawUnsafe(
        `INSERT INTO pharmacy_sales (id, "organizationId", "branchId", "createdByUserId", "updatedAt")
         VALUES ($1, $2, $3, 'cashier', now())`,
        sale,
        organizationId,
        branch
      );
      await db.$executeRawUnsafe(
        `INSERT INTO pharmacy_tenders (id, "organizationId", "branchId", "saleId", "actorId", "deviceId", provider, "providerRef", type, "amountMinor", "businessDate")
         VALUES ($1, $2, $3, $4, 'cashier', 'device', 'QA_PROVIDER', 'charge-1', 'CARD', 1000, current_date)`,
        tender,
        organizationId,
        branch,
        sale
      );
      await insertAttempt(db, organizationId, attempt);
    },
    { userId: actor }
  );
}

const insertAttempt = (db: ScopedDb, organizationId: string, id: string) => {
  const { branch, sale, tender } = ids(organizationId);
  return db.$executeRawUnsafe(
    `INSERT INTO pharmacy_provider_refund_attempts
       (id, "organizationId", "branchId", "saleId", "originalTenderId", "operationRef", "deviceId",
        "businessDate", "amountMinor", reason, provider, "priorProviderRef", "actorId", "postingAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $1, 'device', current_date, 400, 'Returned goods', 'QA_PROVIDER',
       'charge-1', 'cashier', now(), now())`,
    id,
    organizationId,
    branch,
    sale,
    tender
  );
};

const attemptsOf = (organizationId: string) =>
  withTenantDb(organizationId, (db) =>
    db.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM pharmacy_provider_refund_attempts WHERE "organizationId" = $1 ORDER BY id`,
      organizationId
    )
  );

/** The database's refusal, or `null` when the statement ran. */
const refusal = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: unknown) => String(error instanceof Error ? error.message : error)
  );

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

describeIfDatabase('DEV-1073 provider refund attempts in the purge of a business', () => {
  beforeAll(async () => {
    ({ withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db'));
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(withPlatformDb);
    await seedTenantWithAttempt(PURGED_ORG);
    await seedTenantWithAttempt(LIVE_ORG);
  }, 120_000);

  it('seeds one attempt in each business', async () => {
    for (const organizationId of [PURGED_ORG, LIVE_ORG])
      expect(await attemptsOf(organizationId)).toEqual([{ id: ids(organizationId).attempt }]);
  });

  it('never deletes a row for its own tenant, even when the tenant names its own purge', async () => {
    const { attempt } = ids(LIVE_ORG);
    const remove = `DELETE FROM pharmacy_provider_refund_attempts WHERE id = $1`;
    expect(
      await refusal(withTenantDb(LIVE_ORG, (db) => db.$executeRawUnsafe(remove, attempt)))
    ).toMatch(NEVER_DELETED);
    // The purge name alone is not the control plane (`withTenantDb` is not a platform admin).
    expect(
      await refusal(
        withTenantDb(LIVE_ORG, async (db) => {
          await db.$queryRawUnsafe(
            `SELECT set_config('app.purging_organization_id', $1, true)`,
            LIVE_ORG
          );
          return db.$executeRawUnsafe(remove, attempt);
        })
      )
    ).toMatch(NEVER_DELETED);
    expect(await attemptsOf(LIVE_ORG)).toEqual([{ id: attempt }]);
  });

  it('hides another business’s attempts from a tenant: its delete matches no row', async () => {
    const { attempt } = ids(LIVE_ORG);
    await expect(
      withTenantDb(PURGED_ORG, (db) =>
        db.$executeRawUnsafe(`DELETE FROM pharmacy_provider_refund_attempts WHERE id = $1`, attempt)
      )
    ).resolves.toBe(0);
    expect(await attemptsOf(LIVE_ORG)).toEqual([{ id: attempt }]);
  });

  it('refuses the control plane outside the purge of the row’s own tenant', async () => {
    const { attempt } = ids(LIVE_ORG);
    const asPlatform = (purging?: string) =>
      refusal(
        withPlatformDb(async (db) => {
          if (purging !== undefined)
            await db.$queryRawUnsafe(
              `SELECT set_config('app.purging_organization_id', $1, true)`,
              purging
            );
          return db.$executeRawUnsafe(
            `DELETE FROM pharmacy_provider_refund_attempts WHERE id = $1`,
            attempt
          );
        })
      );
    // No purge named, and the purge of a different tenant.
    expect(await asPlatform()).toMatch(NEVER_DELETED);
    expect(await asPlatform(PURGED_ORG)).toMatch(NEVER_DELETED);
    expect(await attemptsOf(LIVE_ORG)).toEqual([{ id: attempt }]);
  });

  it('lets the purge of a business delete its attempts, and only its own', async () => {
    const live = await attemptsOf(LIVE_ORG);
    // The retention worker's own context and statement for one tenant table
    // (src/lib/platform/jobs.ts purgeData): the control plane's transaction, the purged
    // organization named for that transaction, then a DELETE by organization.
    const deleted = await withPlatformDb(async (db) => {
      await db.$queryRaw`SELECT set_config('app.purging_organization_id', ${PURGED_ORG}, true)`;
      return db.$executeRawUnsafe(
        `DELETE FROM "pharmacy_provider_refund_attempts" WHERE "organizationId" = $1`,
        PURGED_ORG
      );
    });
    expect(deleted).toBe(1);
    expect(await attemptsOf(PURGED_ORG)).toEqual([]);
    expect(await attemptsOf(LIVE_ORG)).toEqual(live);
  });

  it('refuses an attempt INSERT from the control plane, and still takes the tenant’s own', async () => {
    const before = await attemptsOf(LIVE_ORG);
    for (const purging of [undefined, LIVE_ORG])
      expect(
        await refusal(
          withPlatformDb(async (db) => {
            if (purging !== undefined)
              await db.$queryRawUnsafe(
                `SELECT set_config('app.purging_organization_id', $1, true)`,
                purging
              );
            return insertAttempt(db, LIVE_ORG, `platform_attempt_${suffix}`);
          })
        )
      ).toMatch(/row-level security policy/);
    expect(await attemptsOf(LIVE_ORG)).toEqual(before);
    expect(
      await refusal(
        withTenantDb(PURGED_ORG, (db) => insertAttempt(db, LIVE_ORG, `foreign_attempt_${suffix}`))
      )
    ).toMatch(/row-level security policy/);
    await withTenantDb(LIVE_ORG, (db) => insertAttempt(db, LIVE_ORG, `own_attempt_${suffix}`));
    expect((await attemptsOf(LIVE_ORG)).map((row) => row.id)).toContain(`own_attempt_${suffix}`);
  });
});
