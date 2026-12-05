/**
 * Q6b — the real allocation procedure identifies which premises licence is
 * missing without creating a transfer or moving stock. Run with TEST_DATABASE_URL
 * pointing at the restricted runtime role of a migrated disposable database.
 */
import { randomUUID } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { seedDepartments } from '@/lib/test-support/departments';
import type { TRPCContext } from '@/server/trpc';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

let disconnect: (() => Promise<void>) | undefined;
afterAll(async () => disconnect?.());

async function fixture(db: ScopedDb, organizationId: string, unlicensed: 'sending' | 'receiving') {
  await seedDepartments(db, [organizationId], ['LEADERSHIP']);
  const role = await db.organizationRole.create({
    data: {
      key: 'stock-clerk',
      name: 'Stock clerk',
      permissions: { create: [{ capability: 'pharmacy:inventory', effect: 'ALLOW' }] },
    },
  });
  const user = await db.user.create({
    data: {
      name: 'Synthetic stock clerk',
      email: `${organizationId}@example.test`,
      department: 'LEADERSHIP',
      title: 'Stock clerk',
      organizationRoleId: role.id,
      role: 'EMPLOYEE',
      status: 'ACTIVE',
    },
  });

  const sending = await db.pharmacyBranch.create({
    data: {
      code: 'SEND',
      name: 'Sending',
      addressLine: '1 Test Road',
      city: 'Lahore',
      provinceCode: 'PB',
    },
  });
  const receiving = await db.pharmacyBranch.create({
    data: {
      code: 'RECV',
      name: 'Receiving',
      addressLine: '2 Test Road',
      city: 'Lahore',
      provinceCode: 'PB',
    },
  });
  await db.pharmacyBranchAssignment.create({ data: { branchId: sending.id, userId: user.id } });

  const licensed = unlicensed === 'sending' ? receiving : sending;
  const ruleSet = await db.jurisdictionRuleSet.findUniqueOrThrow({
    where: { code_version: { code: 'PK-PB', version: 1 } },
  });
  const validFrom = new Date(Date.now() - 30 * 86_400_000);
  const validTo = new Date(Date.now() + 30 * 86_400_000);
  await db.branchRegulatoryProfile.create({
    data: {
      branchId: licensed.id,
      version: 1,
      effectiveFrom: validFrom,
      provinceCode: licensed.provinceCode!,
      jurisdictionRuleSetId: ruleSet.id,
      premises: { addressLine: licensed.addressLine, city: licensed.city },
      licenceCategory: 'PHARMACY',
      licenceNumber: 'SYNTHETIC-LICENCE',
      licenceValidFrom: validFrom,
      licenceValidTo: validTo,
      licenceEvidenceFileRef: 'evidence://q6b/licence',
      permittedSchedules: ['RX'],
      qualifiedPersonRegistration: 'SYNTHETIC-QP',
      qualifiedPersonValidFrom: validFrom,
      qualifiedPersonValidTo: validTo,
      qualifiedPersonCoverageRosterRef: 'evidence://q6b/roster',
      fiscalStatus: 'REGISTERED',
      retentionPolicy: {},
    },
  });

  const source = await db.pharmacyStockLocation.create({
    data: { branchId: sending.id, code: 'STORE', name: 'Sending store', kind: 'STORE' },
  });
  const destination = await db.pharmacyStockLocation.create({
    data: { branchId: receiving.id, code: 'STORE', name: 'Receiving store', kind: 'STORE' },
  });
  const medicine = await db.medicine.create({
    data: {
      productName: 'Synthetic tablets',
      productFamily: 'PHARMACEUTICAL',
      presentations: { create: { organizationId, presentation: 'Tablet' } },
    },
    include: { presentations: true },
  });
  const pack = await db.packLevel.create({
    data: {
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: organizationId,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 1,
      effectiveFrom: validFrom,
    },
  });
  const batch = await db.pharmacyManufacturingBatch.create({
    data: { medicineId: medicine.id, batchNumber: 'Q6B', expiresAt: validTo },
  });
  const { receiveLot } = await import('@/lib/pharmacy/stock-ledger');
  const { lot } = await receiveLot(
    db,
    { organizationId, branchId: sending.id, actorId: user.id },
    {
      manufacturingBatchId: batch.id,
      packLevelId: pack.id,
      stockLocationId: source.id,
      unitsPerPack: 1,
      supplierName: 'Synthetic supplier',
      supplierInvoiceRef: 'Q6B-001',
      unitCostMinor: 100,
      printedMrpMinor: 150,
      receivedExpiresAt: validTo,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 10,
      receivedAt: new Date(),
      idempotencyKey: 'q6b-receive',
    }
  );
  return {
    user,
    input: {
      branchId: sending.id,
      toBranchId: receiving.id,
      lines: [
        {
          sourceLotId: lot.id,
          sourceStockLocationId: source.id,
          destinationStockLocationId: destination.id,
          quantityUnits: 1,
        },
      ],
    },
  };
}

describe.skipIf(!databaseUrl)('branch transfer licence refusals against PostgreSQL', () => {
  it.each([
    ['sending', 'SENDING_PREMISES_NOT_LICENSED'],
    ['receiving', 'RECEIVING_PREMISES_NOT_LICENSED'],
  ] as const)(
    'refuses allocation when only the %s branch lacks a licence',
    async (unlicensed, message) => {
      const { db: runtime } = await import('@/lib/db');
      const { withOrganizationDefaults, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
      const { pharmacyInventoryRouter } = await import('./pharmacy-inventory');
      disconnect = () => runtime.$disconnect();

      const organizationId = `q6b_${randomUUID().replaceAll('-', '')}`;
      const rollback = new Error('Roll back synthetic transfer fixture');
      await expect(
        withPlatformDb(async (db) => {
          const [role] = await db.$queryRaw<
            Array<{ rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean }>
          >`
        SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user
      `;
          expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false });
          const organization = await db.organization.create({
            data: {
              id: organizationId,
              slug: organizationId,
              legalName: 'Synthetic transfer pharmacy',
              displayName: 'Synthetic transfer pharmacy',
              vertical: 'PHARMACY',
              status: 'ACTIVE',
              pharmacyBranchTransfersEnabled: true,
            },
          });

          await withOrganizationDefaults(db, organizationId, async (db) => {
            const { user, input } = await fixture(db, organizationId, unlicensed);
            const context: TRPCContext = {
              db,
              organization,
              entitlements: {
                organizationId,
                enabledModules: ['pharmacy-inventory'],
                modules: [],
                limits: {},
                activeSeats: 1,
                seatLimit: 2,
              },
              session: {
                expires: 'later',
                user: {
                  id: user.id,
                  organizationId,
                  organizationSlug: organization.slug,
                  organizationStatus: organization.status,
                  name: user.name,
                  email: user.email,
                  role: user.role,
                  department: user.department,
                  title: user.title,
                  status: user.status,
                },
              },
              support: null,
              requestMeta: { ip: null, userAgent: null },
              audit: { db, detail: {} },
            };
            const caller = pharmacyInventoryRouter.createCaller(context);
            const movements = await db.pharmacyStockMovement.count({ where: { organizationId } });
            expect(movements).toBeGreaterThan(0);

            await expect(caller.allocateTransfer(input)).rejects.toMatchObject({
              code: 'FORBIDDEN',
              message,
            });

            expect(await db.pharmacyInterbranchTransfer.count({ where: { organizationId } })).toBe(
              0
            );
            expect(await db.pharmacyStockMovement.count({ where: { organizationId } })).toBe(
              movements
            );
          });
          throw rollback;
        })
      ).rejects.toBe(rollback);
    },
    60_000
  );
});
