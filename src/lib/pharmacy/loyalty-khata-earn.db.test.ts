import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { earnKhataCollectionPoints } from './loyalty-khata-earn';

const url = process.env.TEST_DATABASE_URL;

const actorId = 'synthetic-cashier';
const businessDate = new Date('2026-11-29T00:00:00Z');
type Scope = Parameters<typeof earnKhataCollectionPoints>[1];
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

async function setBranch(db: ScopedDb, branchId: string) {
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchId}, true)`;
}

async function seed(withConsent = true) {
  const organizationId = `org_khata_earn_${randomUUID()}`;
  return withTenantDb(
    organizationId,
    async (db) => {
      expect(
        await db.$queryRaw`
      SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = current_user
    `
      ).toEqual([{ rolsuper: false, rolbypassrls: false, rolcanlogin: true }]);
      await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          legalName: 'Synthetic Khata Pharmacy',
          displayName: 'Synthetic Khata Pharmacy',
          currency: 'PKR',
        },
      });
      const branch = (code: string) =>
        db.pharmacyBranch.create({
          data: {
            organizationId,
            code,
            name: code,
            addressLine: 'Synthetic address',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        });
      const { id: branchId } = await branch('MAIN');
      const sibling = await branch('SIBLING');
      const scope = { organizationId, branchId, actorId };
      await setBranch(db, branchId);
      const patient = await db.pharmacyPatient.create({
        data: { organizationId, displayName: 'Synthetic Patient' },
      });
      const customer = await db.pharmacyCustomer.create({
        data: { organizationId, patientId: patient.id, displayName: 'Synthetic Customer' },
      });
      if (withConsent) {
        await db.patientConsent.create({
          data: {
            organizationId,
            patientId: patient.id,
            purpose: 'LOYALTY',
            channel: 'IN_PERSON',
            version: 1,
            granted: true,
            recordedByUserId: actorId,
          },
        });
      }
      const sale = await db.pharmacySale.create({
        data: { organizationId, branchId, customerId: customer.id, createdByUserId: actorId },
      });
      const tender = await db.pharmacyTender.create({
        data: {
          ...scope,
          saleId: sale.id,
          type: 'CREDIT',
          amountMinor: 2500,
          businessDate,
          deviceId: 'synthetic-device',
        },
      });
      const account = await db.pharmacyFamilyAccount.create({
        data: {
          organizationId,
          branchId,
          payerCustomerId: customer.id,
          displayName: 'Synthetic Family',
          creditLimitMinor: 2500,
        },
      });
      const member = await db.pharmacyFamilyMember.create({
        data: { organizationId, branchId, customerId: customer.id, familyAccountId: account.id },
      });
      const chargeId = `khata:${tender.id}`;
      await db.pharmacyKhataEvent.create({
        data: {
          ...scope,
          id: chargeId,
          familyAccountId: account.id,
          kind: 'CHARGE',
          memberId: member.id,
          amountMinor: 2500,
          dueAt: businessDate,
        },
      });
      const version = (version: number, earnPoints: number) =>
        db.pharmacyLoyaltyProgramVersion.create({
          data: {
            organizationId,
            version,
            earnMode: 'POINTS_PER_SPEND_STEP',
            earnPoints,
            perSpendMinor: 1000,
            actorId,
          },
        });
      await version(1, 1);
      const program = await version(2, 2);
      return { scope, sibling, customer, sale, tender, account, chargeId, program };
    },
    { skipDrain: true }
  );
}

async function inBranch<T>(scope: Scope, run: (db: ScopedDb) => Promise<T>) {
  return withTenantDb(
    scope.organizationId,
    async (db) => {
      await setBranch(db, scope.branchId);
      return run(db);
    },
    { skipDrain: true }
  );
}

type Fixture = Awaited<ReturnType<typeof seed>>;

function recordPayment(db: ScopedDb, fixture: Fixture, id: string, amountMinor: number) {
  return db.pharmacyKhataEvent.create({
    data: {
      ...fixture.scope,
      id,
      kind: 'PAYMENT',
      familyAccountId: fixture.account.id,
      settlesChargeId: fixture.chargeId,
      amountMinor,
    },
  });
}

describe.skipIf(!url)(
  'khata collection loyalty on restricted PostgreSQL',
  { timeout: 60_000 },
  () => {
    let previousDatabaseUrl: string | undefined;

    beforeAll(async () => {
      previousDatabaseUrl = process.env.DATABASE_URL;
      if (url) process.env.DATABASE_URL = url;
      ({ withTenantDb } = await import('@/lib/tenancy/scoped-db'));
    }, 60_000);

    afterAll(() => {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    });

    it('excludes refund credits and the current payment from prior cash, uses the latest rule, and deduplicates across commits', async () => {
      const fixture = await seed();
      const { scope, tender, sale, customer, program } = fixture;
      const paymentId = randomUUID();

      await inBranch(scope, async (db) => {
        await recordPayment(db, fixture, randomUUID(), 500);
        // A refund credit relieves debt, but it is not a collection.
        await recordPayment(db, fixture, `khata-refund:${randomUUID()}`, 500);
        const payment = await recordPayment(db, fixture, paymentId, 500);
        expect(await earnKhataCollectionPoints(db, scope, [payment])).toEqual([
          expect.objectContaining({
            ...scope,
            kind: 'KHATA_EARN',
            saleId: sale.id,
            tenderId: tender.id,
            customerId: customer.id,
            programVersionId: program.id,
            points: 2,
            earnStartMinor: 500,
            netPaidMinor: 500,
            expiresAt: null,
            idempotencyKey: `loyalty:khata-earn:${paymentId}`,
          }),
        ]);
      });
      await inBranch(scope, async (db) => {
        const payment = await db.pharmacyKhataEvent.findUniqueOrThrow({ where: { id: paymentId } });
        await expect(earnKhataCollectionPoints(db, scope, [payment])).resolves.toEqual([]);
        expect(
          await db.pharmacyLoyaltyPointsEntry.count({
            where: { organizationId: scope.organizationId },
          })
        ).toBe(1);
      });
    });

    it('refuses a valid collection if its original customer has not consented', async () => {
      const fixture = await seed(false);
      await inBranch(fixture.scope, async (db) => {
        const payment = await recordPayment(db, fixture, randomUUID(), 1000);
        await expect(earnKhataCollectionPoints(db, fixture.scope, [payment])).resolves.toEqual([]);
        expect(
          await db.pharmacyLoyaltyPointsEntry.count({
            where: { organizationId: fixture.scope.organizationId },
          })
        ).toBe(0);
      });
    });

    it('ignores an allocation referring to a tender outside the active branch or business', async () => {
      const fixture = await seed();
      const other = await seed();
      // This synthetic in-memory allocation is never written into either tenant's ledger.
      const allocation = { id: randomUUID(), settlesChargeId: fixture.chargeId, amountMinor: 1000 };
      for (const scope of [{ ...fixture.scope, branchId: fixture.sibling.id }, other.scope]) {
        await inBranch(scope, async (db) => {
          // A wholly absent program would also short-circuit, so prove the branch has a rate.
          expect(
            await db.pharmacyLoyaltyProgramVersion.count({
              where: { organizationId: scope.organizationId },
            })
          ).toBe(2);
          await expect(earnKhataCollectionPoints(db, scope, [allocation])).resolves.toEqual([]);
          expect(
            await db.pharmacyLoyaltyPointsEntry.count({
              where: { organizationId: scope.organizationId },
            })
          ).toBe(0);
        });
      }
    });
  }
);
