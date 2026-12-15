import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';
import { POST } from '@/app/api/cron/outbound-effects/route';

const { patch, unlicensed, resolveLicense } = vi.hoisted(() => {
  const unlicensed = new Set<string>();
  return {
    patch: vi.fn().mockResolvedValue(undefined),
    unlicensed,
    resolveLicense: vi.fn(async (id: string) => ({
      vertical: 'RESTAURANT',
      enabledModules: unlicensed.has(id) ? [] : ['restaurant-loyalty'],
    })),
  };
});
vi.mock('@/lib/wallet/google', () => ({
  createGoogleWalletClient: () => ({ patchLoyaltyObjectBalance: patch }),
}));
vi.mock('@/lib/wallet/modes', () => ({ walletRuntime: () => ({ mode: 'DEMO', google: {} }) }));
vi.mock('@/lib/side-effects/drain', () => ({
  drainDueOrganizations: async () => ({ organizations: 0 }),
}));
vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: resolveLicense,
}));
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL,
  runtime = process.env.M8_TEST_RUNTIME_DATABASE_URL;
const queueTest = it.skipIf(!ownerUrl || !runtime);

async function tick() {
  const res = await POST(
    new Request('https://example.test/api/cron/outbound-effects', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.CRON_SECRET },
    })
  );
  expect(await res.json()).toMatchObject({ wallet: 'ok' });
}

async function withQueue(tenants: string[], passes: number, run: (owner: Client) => Promise<void>) {
  assertDisposableRlsDatabase(ownerUrl!);
  assertDisposableRlsDatabase(runtime!);
  const owner = new Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    // Only this fixture connection seeds and inspects multiple businesses.
    await owner.query("SET app.is_platform_admin = 'true'");
    for (const [index, id] of tenants.entries()) {
      await owner.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,status,"deploymentMode","updatedAt") VALUES ($1,$1,'Fixture','Fixture','RESTAURANT','ACTIVE','SHARED',now())`,
        [id]
      );
      await owner.query(
        `INSERT INTO restaurant_wallet_tenant_config(id,"organizationId","programDisplayName","googleClassSuffix",enabled,"updatedAt") VALUES ($1,$1,'Fixture',$1,true,now())`,
        [id]
      );
      for (let n = 0; n < passes; n++) {
        const key = id + '-' + n;
        await owner.query(
          `INSERT INTO restaurant_customers(id,"organizationId","updatedAt") VALUES ($1,$2,now())`,
          [key, id]
        );
        await owner.query(
          `INSERT INTO restaurant_loyalty_accounts(id,"organizationId","customerId","updatedAt") VALUES ($1,$2,$1,now())`,
          [key, id]
        );
        await owner.query(
          `INSERT INTO restaurant_wallet_passes(id,"organizationId","customerId","loyaltyAccountId",platform,"issuerMode","serialNumber","updatedAt") VALUES ($1,$2,$1,$1,'GOOGLE','DEMO',$1,now())`,
          [key, id]
        );
        await owner.query(
          `INSERT INTO restaurant_wallet_pass_updates(id,"organizationId","passId",reason,"nextAttemptAt","updatedAt") VALUES ($1,$2,$1,'LEDGER',to_timestamp($3),now())`,
          [key, id, index * passes + n]
        );
      }
    }

    vi.stubEnv('CRON_SECRET', randomUUID());
    patch.mockClear();
    resolveLicense.mockClear();
    await run(owner);
  } finally {
    unlicensed.clear();
    vi.unstubAllEnvs();
    await owner.query(
      'UPDATE restaurant_wallet_tenant_config SET enabled=false WHERE "organizationId"=ANY($1::text[])',
      [tenants]
    );
    await owner.end();
  }
}

queueTest('cron drains the oldest five of 25 queued passes in each business', async () => {
  const tenants = [randomUUID(), randomUUID()];
  await withQueue(tenants, 25, async (owner) => {
    await tick();
    for (const tenant of tenants) {
      expect(
        patch.mock.calls.map(([v]) => v.serialNumber).filter((s) => s.startsWith(tenant))
      ).toEqual(Array.from({ length: 5 }, (_, i) => tenant + '-' + i));
      expect(
        (
          await owner.query(
            `SELECT count(*)::int AS remaining FROM restaurant_wallet_pass_updates WHERE "organizationId"=$1 AND status='PENDING'`,
            [tenant]
          )
        ).rows[0].remaining
      ).toBe(20);
    }
  });
});

queueTest('caps licensed deliveries at ten businesses per tick', async () => {
  const tenants = Array.from({ length: 11 }, () => randomUUID());
  await withQueue(tenants, 1, async () => {
    await tick();
    expect(patch.mock.calls.map(([v]) => v.serialNumber)).toEqual(
      tenants.slice(0, 10).map((id) => id + '-0')
    );
    await tick();
    expect(patch).toHaveBeenCalledTimes(11);
    expect(patch).toHaveBeenLastCalledWith({ serialNumber: tenants[10] + '-0', balance: 0 });
  });
});

for (const skipped of [10, 21]) {
  queueTest(
    'rotates past ' + skipped + ' unlicensed businesses and resumes exactly once on return',
    async () => {
      // Seed dates increase with the array index, independent of UUID ordering or wall clock.
      const waiting = Array.from({ length: skipped }, () => randomUUID());
      const active = randomUUID();
      await withQueue([...waiting, active], 1, async (owner) => {
        for (const id of waiting) unlicensed.add(id);
        const returning = waiting[0]!;
        const retry = skipped > 20;
        if (retry)
          await owner.query(
            `UPDATE restaurant_wallet_pass_updates SET status='FAILED',attempts=2 WHERE "organizationId"=$1`,
            [returning]
          );
        const snapshot = async () =>
          (
            await owner.query(
              `SELECT u.id, u.status, u.attempts, u."nextAttemptAt", u."updatedAt", c."updatedAt" AS design
           FROM restaurant_wallet_pass_updates u
           JOIN restaurant_wallet_tenant_config c USING ("organizationId")
          WHERE u."organizationId"=ANY($1::text[]) ORDER BY u.id`,
              [waiting]
            )
          ).rows;
        const before = await snapshot();
        expect(before).toHaveLength(skipped);
        await tick();
        if (skipped > 20) {
          expect(resolveLicense).toHaveBeenCalledTimes(20);
          expect(patch).not.toHaveBeenCalled();
          await tick();
        }
        expect(patch).toHaveBeenCalledExactlyOnceWith({ serialNumber: active + '-0', balance: 0 });
        expect(await snapshot()).toEqual(before);

        unlicensed.delete(returning);
        patch.mockClear();
        await Promise.all([tick(), tick()]);
        expect(patch).toHaveBeenCalledExactlyOnceWith({
          serialNumber: returning + '-0',
          balance: 0,
        });
        expect((await snapshot()).find((row) => row.id === returning + '-0')).toMatchObject({
          status: 'SENT',
          attempts: retry ? 3 : 1,
        });
      });
    }
  );
}
