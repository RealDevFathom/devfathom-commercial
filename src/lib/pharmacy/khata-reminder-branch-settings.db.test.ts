// @vitest-environment node

import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import {
  readKhataReminderSettings,
  saveKhataReminderSettings,
} from './khata-reminder-branch-settings';

const url = process.env.TEST_DATABASE_URL;
const suffix = randomUUID();
const org = `khata-settings-test-${suffix}`;
const otherOrg = `khata-settings-other-test-${suffix}`;
const scope = { organizationId: org, branchId: `main-${suffix}`, actorId: 'synthetic-admin' };
const sibling = { ...scope, branchId: `sibling-${suffix}` };
const concurrent = { ...scope, branchId: `concurrent-${suffix}` };
const inactive = { ...scope, branchId: `inactive-${suffix}` };
const otherBusinessBranch = { ...scope, organizationId: otherOrg, branchId: `other-${suffix}` };
const highRevision = { ...scope, branchId: `high-revision-${suffix}` };
const maxRevision = 2_147_483_647;
const defaults = { enabled: true, cadenceDays: 7, minBalanceMinor: 10_000 };
const updated = { enabled: false, cadenceDays: 30, minBalanceMinor: 100_000_000 };
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

describe.skipIf(!url)(
  'branch reminder settings as the restricted runtime role',
  { timeout: 30_000 },
  () => {
    beforeAll(async () => {
      if (!url) throw new Error('Set TEST_DATABASE_URL via the pharmacy database test runner.');
      process.env.DATABASE_URL = url;
      const scoped = await import('@/lib/tenancy/scoped-db');
      await assertRlsEnforcingRole(scoped.withPlatformDb);
      withTenantDb = scoped.withTenantDb;
      await scoped.withPlatformDb(async (db) => {
        await db.$executeRaw`
        INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "createdAt", "updatedAt")
        VALUES (${org}, ${org}, 'Synthetic khata A', 'Synthetic khata A', 'PHARMACY', 'ACTIVE', now(), now()),
               (${otherOrg}, ${otherOrg}, 'Synthetic khata B', 'Synthetic khata B', 'PHARMACY', 'ACTIVE', now(), now())
      `;
      });
      for (const branch of [
        scope,
        sibling,
        concurrent,
        inactive,
        otherBusinessBranch,
        highRevision,
      ]) {
        await withTenantDb(branch.organizationId, async (db) => {
          await db.pharmacyBranch.create({
            data: {
              id: branch.branchId,
              organizationId: branch.organizationId,
              name: 'Synthetic pharmacy branch',
              code: branch.branchId,
              city: 'Synthetic city',
              provinceCode: 'PB',
              addressLine: 'Synthetic address',
              active: branch !== inactive,
              ...(branch === highRevision ? { khataReminderRevision: maxRevision - 1 } : {}),
            },
          });
        });
      }
    }, 60_000);

    it('reads initial defaults and saves the selected branch without changing a sibling or a different business', async () => {
      await expect(
        withTenantDb(org, (db) => readKhataReminderSettings(db, scope))
      ).resolves.toStrictEqual({
        settings: defaults,
        revision: 0,
      });
      await expect(
        withTenantDb(org, (db) =>
          saveKhataReminderSettings(db, scope, { settings: updated, revision: 0 })
        )
      ).resolves.toStrictEqual({ settings: updated, revision: 1 });
      await expect(
        withTenantDb(org, (db) => readKhataReminderSettings(db, scope))
      ).resolves.toStrictEqual({
        settings: updated,
        revision: 1,
      });
      for (const untouched of [sibling, otherBusinessBranch]) {
        await expect(
          withTenantDb(untouched.organizationId, (db) => readKhataReminderSettings(db, untouched))
        ).resolves.toStrictEqual({ settings: defaults, revision: 0 });
      }
    });

    it.each([
      ['empty branch ID', { ...scope, branchId: '' }],
      ['missing branch', { ...scope, branchId: `missing-${suffix}` }],
      ['inactive branch', inactive],
      ['branch paired with the wrong business', { ...otherBusinessBranch, organizationId: org }],
      ['other business outside the database scope', otherBusinessBranch],
    ])('refuses reads and writes for %s', async (_reason, target) => {
      await expect(
        withTenantDb(org, (db) => readKhataReminderSettings(db, target))
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        withTenantDb(org, (db) =>
          saveKhataReminderSettings(db, target, {
            settings: updated,
            revision: 0,
          })
        )
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('lets only one writer save a shared revision and preserves the winner exactly', async () => {
      const branch = concurrent;
      const attempt = (minBalanceMinor: number) =>
        withTenantDb(org, (db) =>
          saveKhataReminderSettings(db, branch, {
            revision: 0,
            settings: { enabled: false, cadenceDays: 1, minBalanceMinor },
          })
        );
      const outcomes = await Promise.allSettled([attempt(100), attempt(101)]);
      const wins = outcomes.flatMap((outcome) =>
        outcome.status === 'fulfilled' ? [outcome.value] : []
      );
      const losses = outcomes.flatMap((outcome) =>
        outcome.status === 'rejected' ? [outcome.reason] : []
      );
      expect(wins).toHaveLength(1);
      expect(wins[0]).toMatchObject({ revision: 1, settings: { enabled: false, cadenceDays: 1 } });
      expect([100, 101]).toContain(wins[0]?.settings.minBalanceMinor);
      expect(losses).toEqual([expect.objectContaining({ code: 'CONFLICT' })]);
      await expect(
        withTenantDb(org, (db) => readKhataReminderSettings(db, branch))
      ).resolves.toStrictEqual(wins[0]);
    });

    it('preserves the largest representable stored revision without rounding', async () => {
      const value = { settings: updated, revision: maxRevision };
      await expect(
        withTenantDb(org, (db) =>
          saveKhataReminderSettings(db, highRevision, {
            settings: updated,
            revision: maxRevision - 1,
          })
        )
      ).resolves.toStrictEqual(value);
      await expect(
        withTenantDb(org, (db) => readKhataReminderSettings(db, highRevision))
      ).resolves.toStrictEqual(value);
      await expect(
        withTenantDb(org, (db) =>
          saveKhataReminderSettings(db, highRevision, {
            settings: defaults,
            revision: -1,
          })
        )
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });
  }
);
