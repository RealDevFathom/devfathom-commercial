/** Runs against the disposable database and restricted role supplied by the pharmacy DB runner. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedDepartments } from '@/lib/test-support/departments';
import { PHARMACIST_CHECK_DISCLAIMER } from './pharmacist-check';
import { writePharmacistCheckPolicy } from './pharmacist-check-policy';
import { assertRxSaleAllowed, PharmacyRxSaleDenied } from './rx-sale-gate';

const databaseUrl = process.env.TEST_DATABASE_URL;
const rx = { rx: true, restricted: false, controlled: false };
const restricted = { rx: false, restricted: true, controlled: false };
const otc = { rx: false, restricted: false, controlled: false };
const controlled = { rx: true, restricted: true, controlled: true };
const org = `rx-gate-${randomUUID()}`;
const otherOrg = `rx-gate-${randomUUID()}`;
const actors = {
  cashier: `${org}-cashier`,
  pharmacist: `${org}-pharmacist`,
  wildcard: `${org}-wildcard`,
  denied: `${org}-denied`,
  timed: `${org}-timed`,
  owner: `${otherOrg}-owner`,
};
const expiresAt = new Date('2030-01-01T00:00:00.000Z');

describe.skipIf(!databaseUrl)('Rx sale gate with persisted permissions', () => {
  let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
  let disconnect: (() => Promise<void>) | undefined;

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
      const roles = await tx.$queryRaw<
        Array<{ rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean }>
      >`
        SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user
      `;
      expect(roles).toEqual([{ rolsuper: false, rolbypassrls: false, rolcreaterole: false }]);
      for (const id of [org, otherOrg]) {
        await tx.$executeRaw`
          INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
          VALUES (${id}, ${id}, 'Synthetic Rx', 'Synthetic Rx', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())
        `;
      }
    });
    for (const [organizationId, entries] of [
      [
        org,
        [
          { id: actors.cashier },
          { id: actors.pharmacist, grant: 'pharmacy:dispense' },
          { id: actors.wildcard, grant: 'pharmacy:*' },
          { id: actors.denied, grant: 'pharmacy:dispense', deny: true },
          { id: actors.timed, timed: true },
        ],
      ],
      [otherOrg, [{ id: actors.owner, owner: true }]],
    ] as const) {
      await withTenantDb(
        organizationId,
        async (tx) => {
          await seedDepartments(tx, [organizationId], ['LEADERSHIP']);
          for (const entry of entries) {
            const role = await tx.organizationRole.create({
              data: {
                key: 'owner' in entry ? 'owner' : entry.id,
                name: entry.id,
                isSystem: 'owner' in entry,
                ...('grant' in entry &&
                  entry.grant !== undefined && {
                    permissions: {
                      create: [{ capability: entry.grant, effect: 'ALLOW' as const }],
                    },
                  }),
              },
            });
            await tx.user.create({
              data: {
                id: entry.id,
                name: 'Synthetic staff',
                email: `${entry.id}@example.test`,
                department: 'LEADERSHIP',
                title: 'Synthetic staff',
                role: 'owner' in entry ? 'ADMIN' : 'EMPLOYEE',
                organizationRoleId: role.id,
              },
            });
            if ('deny' in entry || 'timed' in entry) {
              await tx.userPermissionOverride.create({
                data: {
                  userId: entry.id,
                  capability: 'pharmacy:dispense',
                  effect: 'deny' in entry ? 'DENY' : 'ALLOW',
                  expiresAt: 'timed' in entry ? expiresAt : null,
                  reason: 'Synthetic sale gate fixture',
                },
              });
            }
          }
        },
        { skipDrain: true }
      );
    }
    await withTenantDb(
      otherOrg,
      async (tx) => {
        const result = await writePharmacistCheckPolicy(
          tx,
          { organizationId: otherOrg, actorId: actors.owner },
          {
            enabled: false,
            expectedVersion: 0,
            disclaimer: { accepted: true, version: PHARMACIST_CHECK_DISCLAIMER.version },
          }
        );
        expect(result.policy).toEqual({ enabled: false, version: 1, source: 'STORED' });
      },
      { userId: actors.owner, skipDrain: true }
    );
  }, 30_000);

  afterAll(async () => {
    await disconnect?.();
    vi.unstubAllEnvs();
  });

  function check(
    actorId: string,
    medicines: Parameters<typeof assertRxSaleAllowed>[2],
    organizationId: string | undefined = org,
    tenantId = org
  ) {
    return withTenantDb(
      tenantId,
      (tx) => assertRxSaleAllowed(tx, { actorId, organizationId }, medicines),
      {
        userId: actorId,
        skipDrain: true,
      }
    );
  }

  it('allows the exact grant for an Rx and a restricted line', async () => {
    await expect(check(actors.pharmacist, [otc, rx, restricted])).resolves.toBeUndefined();
  });

  it('allows an empty or OTC/controlled-only basket without a dispensing grant', async () => {
    await expect(check(actors.cashier, [])).resolves.toBeUndefined();
    await expect(check(actors.cashier, [undefined, otc, controlled])).resolves.toBeUndefined();
  });

  it.each([actors.cashier, actors.wildcard, actors.denied, 'missing-synthetic-actor'])(
    'refuses a mixed basket without a live exact grant (%s)',
    async (actorId) => {
      await expect(check(actorId, [otc, restricted])).rejects.toBeInstanceOf(PharmacyRxSaleDenied);
    }
  );

  it('honors the live expiration cutoff for a persisted override', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(expiresAt.getTime() - 1);
      await expect(check(actors.timed, [rx])).resolves.toBeUndefined();
      vi.setSystemTime(expiresAt);
      await expect(check(actors.timed, [rx])).rejects.toBeInstanceOf(PharmacyRxSaleDenied);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors a stored OFF policy only in the business where it is visible', async () => {
    await expect(check(actors.owner, [rx], otherOrg, otherOrg)).resolves.toBeUndefined();
    await expect(check(actors.cashier, [rx], otherOrg)).rejects.toBeInstanceOf(
      PharmacyRxSaleDenied
    );
    await expect(check(actors.cashier, [rx], '')).rejects.toBeInstanceOf(PharmacyRxSaleDenied);
  });
});
