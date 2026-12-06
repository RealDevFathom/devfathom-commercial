// @vitest-environment node
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
const describeDb = runtimeUrl && ownerUrl ? describe : describe.skip;
const suffix = randomBytes(5).toString('hex');
const organizationId = `org_x6_${suffix}`;
const branchA = `branch_x6a_${suffix}`;
const branchB = `branch_x6b_${suffix}`;
const actorId = `accountant_${suffix}`;
const scopeA = { organizationId, branchId: branchA, actorId };
const scopeB = { organizationId, branchId: branchB, actorId };

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  bookkeeping: typeof import('./bookkeeping');
  tax: typeof import('./tax-profiles');
};
let deps: Deps;
const inTenant = <T>(work: (db: ScopedDb) => Promise<T>) => deps.withTenantDb(organizationId, work);

beforeAll(async () => {
  if (!runtimeUrl || !ownerUrl) return;
  const [scoped, bookkeeping, tax] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('./bookkeeping'),
    import('./tax-profiles'),
  ]);
  deps = { withTenantDb: scoped.withTenantDb, bookkeeping, tax };
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await owner.query(`SET app.is_platform_admin = 'true'`);
    await owner.query(
      `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","createdAt","updatedAt") VALUES ($1,$2,'X6 fixture','X6 fixture','ACTIVE','SHARED',now(),now())`,
      [organizationId, `x6-${suffix}`]
    );
    for (const [id, code] of [
      [branchA, 'A'],
      [branchB, 'B'],
    ]) {
      await owner.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","createdAt","updatedAt") VALUES ($1,$2,$3,'Pharmacy','1 Test Road','Lahore','PB',now(),now())`,
        [id, organizationId, `X6${code}-${suffix}`]
      );
    }
  } finally {
    await owner.end();
  }
}, 120_000);

const posting = (key: string, over: Record<string, unknown> = {}) => ({
  reference: `REF-${key}`,
  kind: 'EXPENSE' as const,
  amountMinor: 500,
  occurredAt: new Date('2026-08-10T10:00:00Z'),
  idempotencyKey: key,
  ...over,
});
const post = (scope: typeof scopeA, input: ReturnType<typeof posting>) =>
  inTenant((db) => deps.bookkeeping.postBookkeepingTransaction(db, scope, input));
const countTransactions = (key: string) =>
  inTenant((db) =>
    db.pharmacyBookkeepingTransaction.count({ where: { organizationId, idempotencyKey: key } })
  );

describeDb('X6 idempotent replay scope', () => {
  it('replays the first bookkeeping result for the same key and payload', async () => {
    const first = await post(scopeA, posting(`same-${suffix}`));
    const again = await post(scopeA, posting(`same-${suffix}`));
    expect(again.id).toBe(first.id);
    expect(await countTransactions(`same-${suffix}`)).toBe(1);
  });

  it('rejects the same bookkeeping key with a different payload and posts nothing', async () => {
    const key = `diff-${suffix}`;
    const first = await post(scopeA, posting(key));
    await expect(post(scopeA, posting(key, { amountMinor: 900 }))).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
    expect(await countTransactions(key)).toBe(1);
    const journal = await inTenant((db) =>
      db.financeJournalEntry.count({ where: { organizationId, sourceId: first.id } })
    );
    expect(journal).toBe(1);
  });

  it('rejects the same key replayed with a different funding account and posts nothing', async () => {
    const key = `fund-${suffix}`;
    const first = await post(scopeA, posting(key, { fundingAccount: 'CASH' }));
    await expect(post(scopeA, posting(key, { fundingAccount: 'BANK' }))).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
    expect(await countTransactions(key)).toBe(1);
    const lines = await inTenant((db) =>
      db.financeJournalLine.findMany({
        where: { organizationId, entry: { sourceId: first.id } },
        select: { accountCode: true },
      })
    );
    expect(lines.map((l) => l.accountCode).sort()).toEqual(['CASH', 'OPERATING_EXPENSE']);
    const again = await post(scopeA, posting(key, { fundingAccount: 'CASH' }));
    expect(again.id).toBe(first.id);
  });

  it('does not return another branch’s bookkeeping record for a reused key', async () => {
    const key = `cross-${suffix}`;
    const first = await post(scopeA, posting(key));
    await expect(post(scopeB, posting(key))).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
    const rows = await inTenant((db) =>
      db.pharmacyBookkeepingTransaction.findMany({
        where: { organizationId, idempotencyKey: key },
      })
    );
    expect(rows.map((row) => [row.id, row.branchId])).toEqual([[first.id, branchA]]);
  });

  const profile = (key: string, year: number, over: Record<string, unknown> = {}) => ({
    name: 'Standard',
    effectiveFrom: new Date(`${year}-01-01T00:00:00Z`),
    effectiveTo: new Date(`${year + 1}-01-01T00:00:00Z`),
    approvalReference: 'APPROVAL-1',
    idempotencyKey: key,
    rules: [
      {
        productClass: 'MEDICINE' as const,
        pctHsCode: '3004',
        priceMode: 'EXCLUSIVE' as const,
        rate: '0',
      },
    ],
    ...over,
  });
  const publish = (scope: typeof scopeA, input: ReturnType<typeof profile>) =>
    inTenant((db) =>
      deps.tax.publishPharmacyTaxProfile(db as ScopedDb, scope, input, 'Asia/Karachi')
    );
  const countProfiles = (key: string) =>
    inTenant((db) =>
      db.pharmacyTaxProfileVersion.count({ where: { organizationId, idempotencyKey: key } })
    );

  it('replays the first tax profile for the same key and payload', async () => {
    const key = `tax-same-${suffix}`;
    const first = await publish(scopeA, profile(key, 2030));
    const again = await publish(scopeA, profile(key, 2030));
    expect(again.id).toBe(first.id);
    expect(await countProfiles(key)).toBe(1);
  });

  it('rejects the same tax-profile key with a different payload', async () => {
    const key = `tax-diff-${suffix}`;
    await publish(scopeA, profile(key, 2032));
    await expect(publish(scopeA, profile(key, 2032, { name: 'Other' }))).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
    expect(await countProfiles(key)).toBe(1);
  });

  it('does not return another branch’s tax profile for a reused key', async () => {
    const key = `tax-cross-${suffix}`;
    const first = await publish(scopeA, profile(key, 2034));
    await expect(publish(scopeB, profile(key, 2034))).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
    const rows = await inTenant((db) =>
      db.pharmacyTaxProfileVersion.findMany({ where: { organizationId, idempotencyKey: key } })
    );
    expect(rows.map((row) => [row.id, row.branchId])).toEqual([[first.id, branchA]]);
  });
});
