// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

import { writePatientConsent } from '@/lib/pharmacy/consent-writer';
import { generateLoyaltyCardCode, hashLoyaltyCardCode } from '@/lib/pharmacy/loyalty-card';
import { formatLoyaltyCardCode } from '@/lib/pharmacy/loyalty-card-code';
import { type ScopedDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { joinPharmacyWallet } from '@/lib/wallet/pharmacy-enrollment';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const runtime = process.env.M8_TEST_RUNTIME_DATABASE_URL;
const phone = '+923000000001';
const sharedCode = generateLoyaltyCardCode();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function memberLinks(db: ScopedDb) {
  return db.pharmacyPatient.findMany({
    orderBy: { id: 'asc' },
    select: {
      id: true,
      consents: { select: { id: true, granted: true, revokedAt: true } },
      retailCustomers: {
        select: { id: true, loyaltyCards: { select: { id: true, revokedAt: true } } },
      },
    },
  });
}

async function seedPharmacy(balance: number) {
  const organizationId = randomUUID();
  return withTenantDb(organizationId, async (db) => {
    const roles = await db.$queryRaw`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `;
    expect(roles).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Fixture',
        displayName: 'Fixture',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    });
    const { id: branchId } = await db.pharmacyBranch.create({
      data: { code: 'N', name: 'North', addressLine: 'Test', city: 'Test', provinceCode: 'PB' },
    });
    async function seedMember(code: string, points: number) {
      const displayName = 'Loyalty member';
      const { id: patientId } = await db.pharmacyPatient.create({
        data: { displayName, phone: '0300 000 0001' },
        select: { id: true },
      });
      const { id: customerId } = await db.pharmacyCustomer.create({
        data: { displayName, patientId, phoneLast4: phone.slice(-4) },
      });
      await writePatientConsent(db, organizationId, 'fixture', {
        patientId,
        purpose: 'LOYALTY',
        channel: 'PHONE',
        granted: true,
        source: 'QR',
      });
      await db.pharmacyLoyaltyPointsEntry.create({
        data: {
          branchId,
          customerId,
          kind: 'ADJUSTMENT',
          points,
          actorId: 'fixture',
          reason: 'Fixture balance',
          idempotencyKey: customerId,
        },
      });
      return db.pharmacyLoyaltyCard.create({
        data: { customerId, codeHash: hashLoyaltyCardCode(code), issuedById: 'fixture' },
        select: { id: true },
      });
    }

    // The phone alone does not identify the member, even within this pharmacy.
    await seedMember(generateLoyaltyCardCode(), 99);
    const { id: cardId } = await seedMember(sharedCode, balance);
    return { organizationId, cardId, balance, links: await memberLinks(db) };
  });
}

it.skipIf(!runtime)(
  'selects the working card and its balance when two pharmacies share a phone and card code',
  async () => {
    assertDisposableRlsDatabase(runtime!);
    vi.stubEnv('DATABASE_URL', runtime!);
    vi.stubEnv('WALLET_MODE', 'TEST');
    const network = vi.fn().mockRejectedValue(new Error('Unexpected network request'));
    vi.stubGlobal('fetch', network);

    const pharmacies = [await seedPharmacy(13), await seedPharmacy(42)];
    const enrolled = [];
    for (const pharmacy of pharmacies) {
      const { organizationId, balance } = pharmacy;
      const joined = await withTenantDb(organizationId, (db) =>
        joinPharmacyWallet(db, organizationId, phone, formatLoyaltyCardCode(sharedCode))
      );
      expect(joined).toMatchObject({ alias: sharedCode, balance });
      expect(joined!.passes.map((pass) => pass.platform).sort()).toEqual(['APPLE', 'GOOGLE']);
      enrolled.push({ ...pharmacy, passes: joined!.passes });
    }

    // Re-read both pharmacies after both joins have committed.
    for (const { organizationId, cardId, links, passes } of enrolled) {
      await withTenantDb(organizationId, async (db) => {
        const stored = await db.walletPass.findMany({
          select: { pharmacyCardId: true, platform: true, serialNumber: true, status: true },
        });
        expect(stored).toHaveLength(2);
        for (const pass of passes) {
          expect(stored).toContainEqual({ ...pass, pharmacyCardId: cardId, status: 'ACTIVE' });
        }
        expect(await db.walletPassRegistration.count()).toBe(0);
        expect(await memberLinks(db)).toEqual(links);
      });
    }
    expect(network).not.toHaveBeenCalled();
  }
);
