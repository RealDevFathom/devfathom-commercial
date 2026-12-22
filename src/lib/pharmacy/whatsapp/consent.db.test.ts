// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

// Keep every handler transaction inside one rollback-only database fixture.
const scope = vi.hoisted(() => ({ tx: null as ScopedDb | null }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: async (_organizationId: string, run: (db: ScopedDb) => Promise<unknown>) => {
    if (!scope.tx) throw new Error('Missing database fixture');
    return run(scope.tx);
  },
}));

import { writePatientConsent } from '../consent-writer';
import { marketingConsent } from '../marketing-service';
import { findCustomerByWhatsApp, handleInboundWhatsAppMessage } from './inbound';
import { normalizeWhatsAppNumber } from './messages';
import { MockWhatsAppProvider, readWhatsAppConfig } from './provider';

const url = process.env.TEST_DATABASE_URL;
const prisma = url ? new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }) : null;
const describeDatabase = url ? describe : describe.skip;
afterAll(async () => prisma?.$disconnect());

async function fixture(
  run: (
    db: ScopedDb,
    organizationId: string,
    patientId: string,
    customerId: string
  ) => Promise<void>
) {
  const rollback = new Error('Rollback fixture');
  await expect(
    prisma!.$transaction(async (tx) => {
      const organizationId = `consent_${randomUUID().replaceAll('-', '')}`;
      await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${organizationId}, true),
        set_config('app.is_platform_admin', 'false', true)`;
      await tx.$executeRaw`INSERT INTO organizations
        (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        VALUES (${organizationId}, ${organizationId}, 'Consent test', 'Consent test',
          'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`;
      const patient = await tx.pharmacyPatient.create({
        data: { organizationId, displayName: 'Consent test', phone: '0300-1234567' },
      });
      const customer = await tx.pharmacyCustomer.create({
        data: {
          organizationId,
          patientId: patient.id,
          displayName: 'Consent test',
          whatsappOptIn: false,
        },
      });
      scope.tx = tx as ScopedDb;
      await run(scope.tx, organizationId, patient.id, customer.id);
      throw rollback;
    })
  ).rejects.toBe(rollback);
  scope.tx = null;
}

describeDatabase('WhatsApp purpose consent database regressions', () => {
  const now = new Date('2026-10-06T13:00:00Z');
  const provider = new MockWhatsAppProvider(readWhatsAppConfig({}));
  const message = (text: string, timestamp: string) => ({
    providerMessageId: `wamid.${randomUUID()}`,
    from: '923001234567',
    text,
    receivedAt: new Date(timestamp),
    phoneNumberId: null,
  });
  const marketingScope = (organizationId: string) => ({
    organizationId,
    branchId: 'unused',
    actorId: 'staff-test',
    timezone: 'UTC',
  });

  it('checks past 50 suffix matches and ignores an inactive exact sender', async () => {
    await fixture(async (db, organizationId, patientId, customerId) => {
      const lookup = () => findCustomerByWhatsApp(db, organizationId, '923001234567');
      // Put 50 different numbers between the two matches in both insertion and ID order.
      const phones = Array.from({ length: 50 }, (_, i) => `031${1000 + i}4567`);
      phones.push('+923001234567');
      const rows = phones.map((phone, index) => {
        const suffix = String(index).padStart(2, '0');
        return {
          patientId: `${patientId}-${suffix}`,
          id: `${customerId}-${suffix}`,
          phone,
        };
      });
      const common = { organizationId, displayName: 'Suffix collision' };
      await db.pharmacyPatient.createMany({
        data: rows.map(({ patientId: id, phone }) => ({ ...common, id, phone })),
      });
      await db.pharmacyCustomer.createMany({
        data: rows.map(({ id, patientId }) => ({ ...common, id, patientId })),
      });
      await expect(lookup()).resolves.toBeNull();
      await db.pharmacyCustomer.update({
        where: { id: customerId },
        data: { active: false },
      });
      await expect(lookup()).resolves.toMatchObject({
        id: `${customerId}-50`,
        patientId: `${patientId}-50`,
      });
    });
  });

  it('refuses a duplicate sender when the second phone uses spaced Urdu digits', async () => {
    await fixture(async (db, organizationId) => {
      const patient = await db.pharmacyPatient.create({
        data: { organizationId, displayName: 'Second sender', phone: '۰۳۰۰ ۱۲۳ ۴۵ ۶۷' },
      });
      await db.pharmacyCustomer.create({
        data: { organizationId, patientId: patient.id, displayName: patient.displayName },
      });
      await expect(findCustomerByWhatsApp(db, organizationId, '923001234567')).resolves.toBeNull();
    });
  });

  it('records STOP for a formatted Urdu phone once and preserves the withdrawal time', async () => {
    await fixture(async (db, organizationId, patientId, customerId) => {
      await db.pharmacyPatient.update({
        where: { id: patientId },
        data: { phone: '۰۳۰۰ ۱۲۳ ۴۵ ۶۷' },
      });
      await db.pharmacyCustomer.update({
        where: { id: customerId },
        data: { whatsappOptIn: true },
      });
      await writePatientConsent(
        db,
        organizationId,
        'staff-test',
        {
          patientId,
          purpose: 'MARKETING',
          channel: 'WHATSAPP',
          granted: true,
          source: 'QR',
        },
        new Date('2026-10-06T09:00:00Z')
      );
      const stop = message('STOP', '2026-10-06T10:00:00Z');
      const apply = () => handleInboundWhatsAppMessage(organizationId, provider, stop, now);
      await expect(apply()).resolves.toBe('OPTED_OUT');
      await expect(apply()).resolves.toBe('DUPLICATE');
      const customer = await db.pharmacyCustomer.findUniqueOrThrow({ where: { id: customerId } });
      expect(customer).toMatchObject({
        whatsappOptIn: false,
        whatsappOptInChangedAt: stop.receivedAt,
      });
      const history = await db.patientConsent.findMany({
        where: { organizationId, patientId, purpose: 'MARKETING', channel: 'WHATSAPP' },
        orderBy: { version: 'asc' },
        select: { granted: true, version: true, revokedAt: true },
      });
      expect(history).toEqual([
        { granted: true, version: 1, revokedAt: null },
        { granted: false, version: 2, revokedAt: stop.receivedAt },
      ]);
    });
  });

  it('resolves exactly the full numbers accepted by the messaging normalizer', async () => {
    await fixture(async (db, organizationId, patientId, customerId) => {
      for (const phone of [
        '+92 300 123 45 67',
        '0300-123-4567 ',
        '300 123 45 67',
        '00 92 300 123 4567',
        '003001234567',
        '0003001234567',
        '٠٣٠٠ ١٢٣ ٤٥٦٧',
        '۰۳00-١٢۳ ۴۵6۷',
        '+1 (202) 555-0100',
        '0012025550100',
        '12345678',
        '123456789012345',
        '00003001234567',
        '123',
        '',
        null,
      ]) {
        await db.pharmacyPatient.update({ where: { id: patientId }, data: { phone } });
        const normalized = normalizeWhatsAppNumber(phone);
        const match = await findCustomerByWhatsApp(
          db,
          organizationId,
          normalized ?? '923001234567'
        );
        expect(match?.id ?? null).toBe(normalized ? customerId : null);
      }
    });
  });

  it('START leaves a utility-only customer ineligible for campaigns', async () => {
    await fixture(async (db, organizationId, patientId, customerId) => {
      await writePatientConsent(
        db,
        organizationId,
        'staff-test',
        {
          patientId,
          purpose: 'REMINDERS',
          channel: 'WHATSAPP',
          granted: true,
        },
        new Date('2026-10-06T09:00:00Z')
      );
      expect(
        await handleInboundWhatsAppMessage(
          organizationId,
          provider,
          message('START', '2026-10-06T10:00:00Z'),
          now
        )
      ).toBe('OPTED_IN');
      expect(
        await db.patientConsent.count({ where: { organizationId, purpose: 'MARKETING' } })
      ).toBe(0);
      expect(await marketingConsent(db, marketingScope(organizationId), customerId, now)).toBe(
        'NO_CONSENT'
      );
    });
  });

  it.each(['COUNTER_TABLET', 'QR'] as const)(
    'delayed START preserves a newer %s refusal',
    async (source) => {
      await fixture(async (db, organizationId, patientId, customerId) => {
        const refusal = await writePatientConsent(
          db,
          organizationId,
          'staff-test',
          {
            patientId,
            purpose: 'MARKETING',
            channel: 'WHATSAPP',
            granted: false,
            source,
          },
          new Date('2026-10-06T11:00:00Z')
        );
        expect(
          await handleInboundWhatsAppMessage(
            organizationId,
            provider,
            message('START', '2026-10-06T10:00:00Z'),
            now
          )
        ).toBe('OPTED_IN');
        expect(await db.patientConsent.findMany({ where: { organizationId } })).toEqual([refusal]);
        expect(await marketingConsent(db, marketingScope(organizationId), customerId, now)).toBe(
          'OPTED_OUT'
        );
      });
    }
  );

  it('delayed STOP preserves newer purpose history while disabling WhatsApp', async () => {
    await fixture(async (db, organizationId, patientId, customerId) => {
      const grant = await writePatientConsent(
        db,
        organizationId,
        'staff-test',
        {
          patientId,
          purpose: 'MARKETING',
          channel: 'WHATSAPP',
          granted: true,
          source: 'QR',
        },
        new Date('2026-10-06T11:00:00Z')
      );
      expect(
        await handleInboundWhatsAppMessage(
          organizationId,
          provider,
          message('STOP', '2026-10-06T10:00:00Z'),
          now
        )
      ).toBe('OPTED_OUT');
      expect(await db.patientConsent.findMany({ where: { organizationId } })).toEqual([grant]);
      expect(await marketingConsent(db, marketingScope(organizationId), customerId, now)).toBe(
        'OPTED_OUT'
      );
    });
  });

  it('excludes a March 1 minor on leap day and admits them on their birthday', async () => {
    await fixture(async (db, organizationId, patientId, customerId) => {
      await db.pharmacyPatient.update({
        where: { id: patientId },
        data: { dateOfBirth: new Date('2010-03-01') },
      });
      await db.pharmacyCustomer.update({
        where: { id: customerId },
        data: { whatsappOptIn: true },
      });
      await writePatientConsent(
        db,
        organizationId,
        'staff-test',
        {
          patientId,
          purpose: 'MARKETING',
          channel: 'WHATSAPP',
          granted: true,
        },
        now
      );
      expect(
        await marketingConsent(
          db,
          marketingScope(organizationId),
          customerId,
          new Date('2028-02-29')
        )
      ).toBe('UNDER_18');
      expect(
        await marketingConsent(
          db,
          marketingScope(organizationId),
          customerId,
          new Date('2028-03-01')
        )
      ).toBeNull();
    });
  });
});
