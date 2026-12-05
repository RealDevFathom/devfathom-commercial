/** Runs against the disposable database and restricted role supplied by the pharmacy DB runner. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedDepartments } from '@/lib/test-support/departments';
import {
  readRxSoloShiftPolicies,
  readRxSoloShiftPolicy,
  readRxSoloShiftPolicyHistory,
  writeRxSoloShiftPolicy,
} from './rx-solo-shift-policy';
import { RX_SOLO_SHIFT_DISCLAIMER, rxSoloShiftDisclaimerRecord } from './rx-solo-shift';

const databaseUrl = process.env.TEST_DATABASE_URL;
const makeTenant = () => {
  const organizationId = `rx-solo-${randomUUID()}`;
  return {
    organizationId,
    actorId: `${organizationId}-owner`,
    branchId: `${organizationId}-branch`,
  };
};
const home = makeTenant();
const away = makeTenant();
const branchWithoutPolicy = `${home.organizationId}-second-branch`;
const disclaimer = { accepted: true, version: RX_SOLO_SHIFT_DISCLAIMER.version };
const acceptance = rxSoloShiftDisclaimerRecord();
const defaultOff = { enabled: false, version: 0, source: 'DEFAULT' };

describe.skipIf(!databaseUrl)('solo-shift policy on migrated PostgreSQL', () => {
  let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
  let disconnect: (() => Promise<void>) | undefined;
  const options = (actorId: string) => ({ userId: actorId, skipDrain: true });

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.search ||
      !/(?:^|[_-])(?:test|e2e|tmp|disposable)(?:[_-]|$)/.test(url.pathname.slice(1))
    ) {
      throw new Error('Use a local disposable pharmacy test database.');
    }
    vi.stubEnv('DATABASE_URL', databaseUrl);
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    await scoped.withPlatformDb(async (tx) => {
      expect(
        await tx.$queryRaw`
        SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user
      `
      ).toEqual([{ rolsuper: false, rolbypassrls: false, rolcreaterole: false }]);
      expect(
        await tx.$queryRaw`
        SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE oid = 'pharmacy_rx_solo_shift_policy_changes'::regclass
      `
      ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
      for (const { organizationId: id } of [home, away]) {
        await tx.$executeRaw`
          INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
          VALUES (${id}, ${id}, 'Synthetic Shift', 'Synthetic Shift', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())
        `;
      }
    });
    for (const tenant of [home, away]) {
      await withTenantDb(
        tenant.organizationId,
        async (tx) => {
          await seedDepartments(tx, [tenant.organizationId], ['LEADERSHIP']);
          const role = await tx.organizationRole.create({
            data: { key: 'owner', name: 'Owner', isSystem: true },
          });
          await tx.user.create({
            data: {
              id: tenant.actorId,
              name: 'Synthetic owner',
              email: `${tenant.actorId}@example.test`,
              department: 'LEADERSHIP',
              title: 'Owner',
              role: 'ADMIN',
              organizationRoleId: role.id,
            },
          });
          const createBranch = (id: string, code: string) =>
            tx.pharmacyBranch.create({
              data: {
                id,
                code,
                name: code,
                addressLine: '1 Fixture Road',
                city: 'Synthetic City',
                provinceCode: 'PB',
              },
            });
          await createBranch(tenant.branchId, 'PRIMARY');
          if (tenant === home) await createBranch(branchWithoutPolicy, 'SECONDARY');
        },
        options(tenant.actorId)
      );
    }
  }, 30_000);

  afterAll(async () => {
    // Append-only policy rows are left in the disposable database, under unique fixture IDs.
    await disconnect?.();
    vi.unstubAllEnvs();
  });

  it('records ON and OFF at successive versions and orders same-time history by version', async () => {
    await withTenantDb(
      home.organizationId,
      async (tx) => {
        const on = { branchId: home.branchId, enabled: true, expectedVersion: 0, disclaimer };
        await expect(
          readRxSoloShiftPolicy(tx, home.organizationId, home.branchId)
        ).resolves.toEqual(defaultOff);
        await expect(writeRxSoloShiftPolicy(tx, home, on)).resolves.toEqual({
          changed: true,
          previous: defaultOff,
          policy: { enabled: true, version: 1, source: 'STORED' },
          acceptedDisclaimer: acceptance,
        });
        await expect(writeRxSoloShiftPolicy(tx, home, on)).resolves.toMatchObject({
          changed: false,
          acceptedDisclaimer: null,
          policy: { enabled: true, version: 1 },
        });
        await expect(
          writeRxSoloShiftPolicy(tx, home, {
            branchId: home.branchId,
            enabled: false,
            expectedVersion: 0,
          })
        ).rejects.toMatchObject({ reason: 'VERSION_CONFLICT' });
        await expect(
          writeRxSoloShiftPolicy(tx, home, {
            branchId: home.branchId,
            enabled: false,
            expectedVersion: 1,
          })
        ).resolves.toEqual({
          changed: true,
          previous: { enabled: true, version: 1, source: 'STORED' },
          policy: { enabled: false, version: 2, source: 'STORED' },
          acceptedDisclaimer: null,
        });
        const [clock] = await tx.$queryRaw<Array<{ changedAt: Date }>>`
        SELECT CURRENT_TIMESTAMP::timestamp(3) AS "changedAt"
      `;
        const rows = await readRxSoloShiftPolicyHistory(tx, home.organizationId, {
          branchId: home.branchId,
        });
        const common = {
          branchId: home.branchId,
          actorUserId: home.actorId,
          changedAt: clock.changedAt,
        };
        expect(rows).toEqual([
          {
            ...common,
            id: expect.any(String),
            enabled: false,
            version: 2,
            acknowledgement: null,
            disclaimerVersion: null,
          },
          {
            ...common,
            id: expect.any(String),
            enabled: true,
            version: 1,
            acknowledgement: acceptance,
            disclaimerVersion: disclaimer.version,
          },
        ]);
        await expect(
          readRxSoloShiftPolicyHistory(tx, home.organizationId, { limit: 1 })
        ).resolves.toEqual(rows.slice(0, 1));
        await expect(readRxSoloShiftPolicies(tx, home.organizationId)).resolves.toEqual(
          new Map([
            [
              home.branchId,
              {
                enabled: false,
                version: 2,
                source: 'STORED',
                actorUserId: home.actorId,
                changedAt: clock.changedAt,
              },
            ],
          ])
        );
        await expect(
          readRxSoloShiftPolicy(tx, home.organizationId, branchWithoutPolicy)
        ).resolves.toEqual(defaultOff);
      },
      options(home.actorId)
    );
  });

  it('keeps a real ON row invisible outside the business and requested branch', async () => {
    await withTenantDb(
      away.organizationId,
      (tx) =>
        writeRxSoloShiftPolicy(tx, away, {
          branchId: away.branchId,
          enabled: true,
          expectedVersion: 0,
          disclaimer,
        }),
      options(away.actorId)
    );
    await withTenantDb(
      away.organizationId,
      async (tx) => {
        await expect(
          readRxSoloShiftPolicy(tx, away.organizationId, away.branchId, { lock: 'share' })
        ).resolves.toEqual({ enabled: true, version: 1, source: 'STORED' });
        await expect(
          readRxSoloShiftPolicy(tx, away.organizationId, home.branchId)
        ).resolves.toEqual(defaultOff);
        await expect(
          readRxSoloShiftPolicyHistory(tx, away.organizationId, { branchId: home.branchId })
        ).resolves.toEqual([]);
      },
      options(away.actorId)
    );
    await withTenantDb(
      home.organizationId,
      async (tx) => {
        await expect(
          readRxSoloShiftPolicy(tx, away.organizationId, away.branchId)
        ).resolves.toEqual(defaultOff);
        await expect(readRxSoloShiftPolicies(tx, away.organizationId)).resolves.toEqual(new Map());
        await expect(readRxSoloShiftPolicyHistory(tx, away.organizationId)).resolves.toEqual([]);
        await expect(
          writeRxSoloShiftPolicy(tx, home, {
            branchId: away.branchId,
            enabled: true,
            expectedVersion: 0,
            disclaimer,
          })
        ).rejects.toMatchObject({ reason: 'BRANCH_NOT_FOUND' });
      },
      options(home.actorId)
    );
  });
});
