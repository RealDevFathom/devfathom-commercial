// @vitest-environment node

import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';

import { assertDisposableRlsDatabase } from './disposable-rls-database';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;
const runId = randomUUID();
const business = `f6-business-${runId}`;
const otherBusiness = `f6-other-${runId}`;
const ownerId = `f6-owner-${runId}`;
const rolelessId = `f6-roleless-${runId}`;
const otherOwnerId = `f6-other-owner-${runId}`;
const now = new Date('2026-12-04T12:00:00Z');
const pin = '4826';
const action = 'pharmacySales.refundTender';

let scoped: typeof import('@/lib/tenancy/scoped-db');
let refund: typeof import('@/lib/pharmacy/refund-authorization');
let disconnect: (() => Promise<void>) | undefined;
const businesses: string[] = [];

const tenant = <T>(organizationId: string, userId: string, work: (db: ScopedDb) => Promise<T>) =>
  scoped.withTenantDb(organizationId, work, { userId, skipDrain: true });

// RFC 6238's public SHA-1 example key, in ASCII and Base32.
const testKey = '12345678901234567890';
const testSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
function currentCode() {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now.getTime() / 30_000)));
  const digest = createHmac('sha1', testKey).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function seedBusiness(organizationId: string, userId: string, addRoleless = false) {
  await scoped.withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic F6 Pharmacy',
        displayName: 'Synthetic F6 Pharmacy',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        requireApprovalAuthenticator: true,
      },
    })
  );
  businesses.push(organizationId);

  return tenant(organizationId, userId, async (db) => {
    await seedDepartments(db, [organizationId], ['LEADERSHIP']);
    const template = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'owner')!;
    const ownerRole = await db.organizationRole.create({
      data: {
        organizationId,
        key: template.key,
        name: template.name,
        isSystem: template.isSystem,
        permissions: {
          create: template.capabilities.map((capability) => ({ capability, effect: 'ALLOW' })),
        },
      },
    });

    const makeMember = (id: string, organizationRoleId: string | null) =>
      db.user.create({
        data: {
          organizationId,
          id,
          email: `${id}@example.test`,
          name: 'Synthetic F6 Member',
          department: 'LEADERSHIP',
          title: 'Pharmacy staff',
          role: 'EMPLOYEE',
          status: 'ACTIVE',
          organizationRoleId,
        },
        select: { id: true, role: true, department: true, status: true },
      });

    const owner = await makeMember(userId, ownerRole.id);
    const roleless = addRoleless ? await makeMember(rolelessId, null) : null;
    return { owner, roleless };
  });
}

describeDb('F6 signed-in pharmacy refund approver eligibility and credentials', () => {
  let local: Awaited<ReturnType<typeof seedBusiness>>;
  let foreign: Awaited<ReturnType<typeof seedBusiness>>;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('A disposable test database is required.');
    assertDisposableRlsDatabase(databaseUrl);
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('PLATFORM_ENCRYPTION_KEY', randomBytes(32).toString('base64'));

    scoped = await import('@/lib/tenancy/scoped-db');
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    refund = await import('@/lib/pharmacy/refund-authorization');

    local = await seedBusiness(business, ownerId, true);
    foreign = await seedBusiness(otherBusiness, otherOwnerId);
  }, 90_000);

  afterAll(async () => {
    try {
      for (const organizationId of businesses) {
        await tenant(organizationId, '', async (db) => {
          await db.user.deleteMany({ where: { organizationId } });
          await db.organizationRole.deleteMany({ where: { organizationId } });
          await db.organizationDepartment.deleteMany({ where: { organizationId } });
        });
        await scoped.withPlatformDb((db) =>
          db.organization.delete({ where: { id: organizationId } })
        );
      }
    } finally {
      await disconnect?.();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('admits a member with only the system Owner role and requires the configured credential', async () => {
    const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
    const { encryptSecret } = await import('@/lib/secret-crypto');
    const hash = await hashOperatorCredential('PIN', pin);
    const rollback = new Error('Roll back the approval evidence and credentials');

    await expect(
      tenant(business, ownerId, async (db) => {
        await expect(refund.actorMayRefund(db, local.owner, now)).resolves.toBe(true);
        const profile = await db.restaurantStaffProfile.create({
          data: { organizationId: business, userId: ownerId, displayName: 'Synthetic F6 Owner' },
        });
        await db.restaurantOperatorCredential.create({
          data: {
            organizationId: business,
            staffProfileId: profile.id,
            type: 'PIN',
            credentialHash: hash,
          },
        });
        await db.approvalAuthenticator.create({
          data: {
            organizationId: business,
            userId: ownerId,
            encryptedSecret: encryptSecret(testSecret),
            enabledAt: new Date(now.getTime() - 60_000),
          },
        });
        const verify = (secret: string) =>
          refund.verifyRefundPin(
            db,
            { organizationId: business, actorId: ownerId, pin: secret, action },
            now
          );
        const code = currentCode();

        await expect(verify(pin)).resolves.toEqual({ blocked: refund.REFUND_PIN_BLOCKED });
        await expect(verify(code)).resolves.toEqual({ verified: true });

        await db.organization.update({
          where: { id: business },
          data: { requireApprovalAuthenticator: false },
        });
        await expect(verify(code)).resolves.toEqual({ blocked: refund.REFUND_PIN_BLOCKED });
        await expect(verify(pin)).resolves.toEqual({ verified: true });

        const approvals = await db.auditLog.findMany({
          where: { organizationId: business, actorId: ownerId, action, outcome: 'SUCCESS' },
          select: { metadata: true },
        });
        expect(
          approvals
            .map(({ metadata }) => (metadata as { approvalMethod: string }).approvalMethod)
            .sort()
        ).toEqual(['AUTHENTICATOR', 'PIN']);
        // Approval audit rows are append-only. Keep them and the credentials in this rollback.
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('refuses an active member with no organization role at the eligibility guard', async () => {
    await tenant(business, rolelessId, async (db) => {
      await expect(refund.actorMayRefund(db, local.roleless!, now)).resolves.toBe(false);
    });
  });

  it('refuses an Owner from another business at the eligibility guard', async () => {
    await tenant(otherBusiness, otherOwnerId, async (db) => {
      await expect(refund.actorMayRefund(db, foreign.owner, now)).resolves.toBe(true);
    });
    await tenant(business, ownerId, async (db) => {
      await expect(refund.actorMayRefund(db, foreign.owner, now)).resolves.toBe(false);
    });
  });
});
