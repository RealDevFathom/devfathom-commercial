// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { mintWalletAlias } from '@/lib/wallet/alias';
import { mintEnrollmentLink, startEnrollment, verifyEnrollment } from '@/lib/wallet/enrollment';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async (organizationId: string) => ({
    organizationId,
    vertical: 'RESTAURANT',
    enabledModules: ['restaurant-loyalty'],
    limits: { 'loyalty.activeCustomers.max': 1 },
  }),
}));

const runtime = process.env.M8_TEST_RUNTIME_DATABASE_URL;
const memberPhone = '+923000000001';
const otherPhone = '+923000000002';

async function fullProgramme() {
  const organizationId = randomUUID();
  const { token, tokenHash } = mintEnrollmentLink('https://fixture.example.test');
  await withTenantDb(organizationId, async (db) => {
    const roles = await db.$queryRaw`
      SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `;
    expect(roles).toEqual([{ rolcanlogin: true, rolsuper: false, rolbypassrls: false }]);
    await db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Fixture',
        displayName: 'Fixture',
        vertical: 'RESTAURANT',
        status: 'ACTIVE',
      },
    });
    const branch = await db.restaurantBranch.create({ data: { name: 'Fixture' } });
    await db.walletTenantConfig.create({
      data: {
        enabled: true,
        programDisplayName: 'Fixture rewards',
        googleClassSuffix: mintWalletAlias().replace('wla_', 'wgc_'),
      },
    });
    await db.walletEnrollmentLink.create({
      data: { branchId: branch.id, tokenHash, phoneJoin: true },
    });
  });

  async function join(phone: string) {
    let otp = '';
    const attempt = await startEnrollment({
      organizationId,
      token,
      phone,
      sendOtp: async (challenge) => {
        otp = challenge.otp;
      },
    });
    expect(otp).toMatch(/^\d{6}$/);
    return verifyEnrollment({ organizationId, token, attemptId: attempt!.id, otp, consent: true });
  }

  const active = await join(memberPhone);
  expect(active?.passes).toHaveLength(2);
  return { organizationId, join, active };
}

describe.skipIf(!runtime)('restaurant wallet enrollment at the active member limit', () => {
  beforeEach(() => {
    assertDisposableRlsDatabase(runtime!);
    vi.stubEnv('DATABASE_URL', runtime!);
    vi.stubEnv('WALLET_MODE', 'TEST');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('leaves no new customer or phone behind when the last place is taken', async () => {
    const { organizationId, join } = await fullProgramme();
    expect(await join(otherPhone)).toBeNull();
    await withTenantDb(organizationId, async (db) => {
      expect(await db.restaurantCustomer.count()).toBe(1);
      expect(await db.customerIdentifier.count({ where: { normalizedValue: otherPhone } })).toBe(0);
      expect(await db.loyaltyAccount.count()).toBe(1);
      expect(await db.walletPass.count()).toBe(2);
      expect(await db.customerConsent.count()).toBe(1);
      expect(await db.customerInteraction.count()).toBe(1);
    });
  });

  it('leaves an existing contact unchanged when reactivation is declined', async () => {
    const { organizationId, join } = await fullProgramme();
    const contact = await withTenantDb(organizationId, async (db) => {
      const { id: customerId } = await db.restaurantCustomer.create({ data: {} });
      await db.loyaltyAccount.create({
        data: { customerId, active: false, deactivatedAt: new Date() },
      });
      return db.customerIdentifier.create({
        data: { customerId, kind: 'PHONE', normalizedValue: otherPhone },
      });
    });
    expect(await join(otherPhone)).toBeNull();
    await withTenantDb(organizationId, async (db) => {
      expect(await db.customerIdentifier.findUnique({ where: { id: contact.id } })).toEqual(
        contact
      );
      expect(await db.loyaltyAccount.count({ where: { active: true } })).toBe(1);
    });
  });

  it('returns the active member’s existing alias and passes at capacity', async () => {
    const { active, join } = await fullProgramme();
    expect(await join(memberPhone)).toEqual(active);
  });
});
