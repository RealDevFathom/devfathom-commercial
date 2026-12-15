import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';
import { POST } from '@/app/api/cron/outbound-effects/route';

const patch = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@/lib/wallet/google', () => ({
  createGoogleWalletClient: () => ({ patchLoyaltyObjectBalance: patch }),
}));
vi.mock('@/lib/wallet/modes', () => ({ walletRuntime: () => ({ mode: 'DEMO', google: {} }) }));
vi.mock('@/lib/side-effects/drain', () => ({
  drainDueOrganizations: async () => ({ organizations: 0 }),
}));
vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async () => ({
    vertical: 'RESTAURANT',
    enabledModules: ['restaurant-loyalty'],
  }),
}));
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL,
  runtime = process.env.M8_TEST_RUNTIME_DATABASE_URL;
it.skipIf(!ownerUrl || !runtime)(
  'cron drains the oldest five of 25 queued passes in each business',
  async () => {
    assertDisposableRlsDatabase(ownerUrl!);
    assertDisposableRlsDatabase(runtime!);
    const owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    const tenants = [randomUUID(), randomUUID()];
    try {
      // The isolated fixture connection seeds and inspects both businesses.
      // The cron handler uses its own runtime connection and scopes each delivery.
      await owner.query("SET app.is_platform_admin = 'true'");
      for (const id of tenants) {
        await owner.query(
          `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,status,"deploymentMode","updatedAt") VALUES ($1,$1,'Fixture','Fixture','RESTAURANT','ACTIVE','SHARED',now())`,
          [id]
        );
        await owner.query(
          `INSERT INTO restaurant_wallet_tenant_config(id,"organizationId","programDisplayName","googleClassSuffix",enabled,"updatedAt") VALUES ($1,$1,'Fixture',$1,true,now())`,
          [id]
        );
        for (let n = 0; n < 25; n++) {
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
            [key, id, n]
          );
        }
      }
      const secret = randomUUID();
      vi.stubEnv('CRON_SECRET', secret);
      const res = await POST(
        new Request('https://example.test/api/cron/outbound-effects', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + secret },
        })
      );
      expect(await res.json()).toMatchObject({ wallet: 'ok' });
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
    } finally {
      await owner.query(
        'UPDATE restaurant_wallet_tenant_config SET enabled=false WHERE "organizationId"=ANY($1::text[])',
        [tenants]
      );
      await owner.end();
      vi.unstubAllEnvs();
    }
  }
);
