// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pharmacyLoyaltyRouter } from '@/app/(app)/pharmacy/loyalty/loyalty-router';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import { readSmsConfig } from '../sms/provider';
import { processDueWhatsAppKhataReminders } from './khata-reminders';
import { MockWhatsAppProvider, readWhatsAppConfig } from './provider';

vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async () => ({ enabledModules: ['pharmacy-crm'] }),
}));

const url = process.env.TEST_DATABASE_URL;
const now = new Date('2026-11-30T12:00:00Z');

async function fixture() {
  const organizationId = randomUUID();
  const branchId = randomUUID();
  const actorId = randomUUID();
  await withTenantDb(organizationId, async (db) => {
    const [role] = await db.$queryRaw<{ restricted: boolean }[]>`
      SELECT NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AS restricted
      FROM pg_roles WHERE rolname = current_user`;
    expect(role.restricted).toBe(true);
    await db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        displayName: 'Synthetic pharmacy',
        legalName: 'Synthetic pharmacy',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        timezone: 'UTC',
      },
    });
    await db.organizationDepartment.create({
      data: { organizationId, key: 'Pharmacy', name: 'Pharmacy' },
    });
    await db.user.create({
      data: {
        id: actorId,
        organizationId,
        name: 'Fixture Admin',
        email: actorId + '@example.invalid',
        department: 'Pharmacy',
        title: 'Owner',
        role: 'ADMIN',
      },
    });
    await db.pharmacyBranch.create({
      data: {
        id: branchId,
        organizationId,
        name: 'Synthetic branch',
        code: 'fixture',
        addressLine: '1 Road',
        city: 'Lahore',
        provinceCode: 'PB',
        khataReminderEnabled: true,
      },
    });
  });

  async function payer(displayName: string, phone: string) {
    return withTenantDb(organizationId, async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${branchId},true)`;
      const patientId = randomUUID();
      await db.pharmacyPatient.create({
        data: { id: patientId, organizationId, displayName, phone },
      });
      const { id: customerId } = await db.pharmacyCustomer.create({
        data: {
          organizationId,
          patientId,
          displayName,
          whatsappOptIn: true,
          preferredLanguage: 'en',
        },
      });
      await db.patientConsent.create({
        data: {
          organizationId,
          patientId,
          purpose: 'REMINDERS',
          channel: 'WHATSAPP',
          version: 1,
          granted: true,
          recordedByUserId: actorId,
          recordedAt: new Date('2026-11-20'),
        },
      });
      const { id: familyAccountId } = await db.pharmacyFamilyAccount.create({
        data: {
          organizationId,
          branchId,
          displayName,
          payerCustomerId: customerId,
        },
      });
      const { id: memberId } = await db.pharmacyFamilyMember.create({
        data: {
          organizationId,
          branchId,
          familyAccountId,
          customerId,
        },
      });
      await db.pharmacyKhataEvent.create({
        data: {
          organizationId,
          branchId,
          familyAccountId,
          memberId,
          kind: 'CHARGE',
          amountMinor: 50000,
          occurredAt: new Date('2026-11-28'),
          dueAt: new Date('2026-11-29'),
          actorId,
        },
      });
      return { customerId, patientId };
    });
  }

  async function setLanguage(customerId: string, preferredLanguage: 'ur' | 'en') {
    await withTenantDb(organizationId, async (db) => {
      const caller = pharmacyLoyaltyRouter.createCaller({
        db,
        session: {
          expires: 'later',
          user: { id: actorId, organizationId, role: 'ADMIN', status: 'ACTIVE' },
        },
        organization: { id: organizationId },
        entitlements: { organizationId, modules: [], enabledModules: ['pharmacy-crm'] },
        support: null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      } as unknown as TRPCContext);
      return caller.setReminderLanguage({ branchId, customerId, preferredLanguage });
    });
    const saved = await withTenantDb(organizationId, (db) =>
      db.pharmacyCustomer.findUniqueOrThrow({
        where: { id: customerId },
        select: { preferredLanguage: true },
      })
    );
    expect(saved.preferredLanguage).toBe(preferredLanguage);
  }

  async function run(urduOrder = 'balance,name') {
    const config = readWhatsAppConfig({
      PHARMACY_WHATSAPP_PROVIDER: 'mock',
      PHARMACY_WHATSAPP_ORGANIZATION_ID: organizationId,
      PHARMACY_WHATSAPP_PHONE_NUMBER_ID: 'synthetic',
      PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_EN: 'fixture_en',
      PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_UR: 'fixture_ur',
      PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_UR_PARAMETERS: urduOrder,
    });
    const provider = new MockWhatsAppProvider(config);
    const result = await processDueWhatsAppKhataReminders({
      now,
      config,
      provider,
      smsConfig: readSmsConfig({}),
    });
    return { result, calls: provider.calls };
  }
  return { organizationId, actorId, payer, setLanguage, run };
}

describe.skipIf(!url)('Persisted Khata reminder preferences', () => {
  beforeAll(() => {
    vi.stubEnv('DATABASE_URL', url);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('selects each payer’s saved template and placeholder order in the same scheduled run', async () => {
    const { payer, setLanguage, run } = await fixture();
    const first = await payer('North household', '12025550101');
    await payer('South household', '12025550102');
    await setLanguage(first.customerId, 'ur');
    const { result, calls } = await run();
    expect(result).toMatchObject({ scanned: 2, prepared: 2, sent: 0 });
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          to: '12025550101',
          language: 'ur',
          templateName: 'fixture_ur',
          parameters: ['500.00', 'North household'],
        }),
        expect.objectContaining({
          to: '12025550102',
          language: 'en',
          templateName: 'fixture_en',
          parameters: ['South household', '500.00'],
        }),
      ])
    );
  });

  it('does not substitute English for an invalid Urdu order or consume the next valid attempt', async () => {
    const { payer, setLanguage, run } = await fixture();
    const { customerId } = await payer('West household', '12025550103');
    await setLanguage(customerId, 'ur');
    const blocked = await run('balance,balance');
    expect(blocked.calls).toEqual([]);
    expect(blocked.result).toMatchObject({
      skippedConfiguration: 1,
      configurationErrors: ['KHATA_TEMPLATE_UR_NOT_CONFIGURED'],
    });
    await setLanguage(customerId, 'en');
    expect((await run()).calls).toMatchObject([{ language: 'en', templateName: 'fixture_en' }]);
  });

  it('does not opt a customer back in when a language is saved after opt-out', async () => {
    const { organizationId, payer, setLanguage, run } = await fixture();
    const { customerId } = await payer('Central household', '12025550105');
    await withTenantDb(organizationId, (db) =>
      db.pharmacyCustomer.update({
        where: { id: customerId },
        data: { whatsappOptIn: false },
      })
    );
    await setLanguage(customerId, 'ur');
    const { result, calls } = await run();
    expect(result).toMatchObject({ scanned: 1, skippedNoConsent: 1, prepared: 0, sent: 0 });
    expect(calls).toEqual([]);
  });

  it('keeps a newer consent withdrawal effective across a language change', async () => {
    const { organizationId, actorId, payer, setLanguage, run } = await fixture();
    const { customerId, patientId } = await payer('East household', '12025550104');
    await withTenantDb(organizationId, (db) =>
      db.patientConsent.create({
        data: {
          organizationId,
          patientId,
          purpose: 'REMINDERS',
          channel: 'WHATSAPP',
          version: 2,
          granted: false,
          recordedByUserId: actorId,
          recordedAt: new Date('2026-11-29'),
          revokedAt: new Date('2026-11-29'),
        },
      })
    );
    await setLanguage(customerId, 'ur');
    const { result, calls } = await run();
    expect(result).toMatchObject({ scanned: 1, skippedNoConsent: 1, prepared: 0, sent: 0 });
    expect(calls).toEqual([]);
  });
});
