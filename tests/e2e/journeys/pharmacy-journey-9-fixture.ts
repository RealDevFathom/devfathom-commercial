import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { require as requireTs } from 'tsx/cjs/api';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import type { ScopedDb } from '../../../src/lib/tenancy/scoped-db';
import { PHARMACY_E2E as pharmacy } from '../pharmacy-counter-fixture';

export const otherBranchId = 'branch_pharmacy_journey_9_other';
const otherLocationId = 'location_pharmacy_journey_9_other';
const otherInvoice = 'JOURNEY-9-SYNTHETIC';
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const { organizationId, branchId, adminId, medicines, pharmacistRoleId, sop } = pharmacy;

// The generated Prisma client uses import.meta. Load the fixture's DB modules
// through the same TypeScript runtime as the existing pharmacy seed.
const { PrismaClient } = requireTs(
  '../../../src/generated/prisma/client.ts',
  __filename
) as typeof import('../../../src/generated/prisma/client');
const { receiveLot } = requireTs(
  '../../../src/lib/pharmacy/stock-ledger.ts',
  __filename
) as typeof import('../../../src/lib/pharmacy/stock-ledger');

function localDatabase(baseURL: string | undefined) {
  if (!baseURL || process.env.STAGING_DEMO_SEED === '1')
    throw new Error('Journey 9 requires the isolated local pharmacy E2E lane.');
  const app = new URL(baseURL);
  const db = new URL(resolvePharmacyE2eDatabaseUrl());
  if (
    app.protocol !== 'http:' ||
    !loopback.has(app.hostname) ||
    !loopback.has(db.hostname) ||
    !/(?:^|[_-])disposable(?:[_-]|$)/.test(db.pathname.slice(1))
  ) {
    throw new Error('Journey 9 requires a loopback app and loopback disposable database.');
  }
  return db.href;
}

/** Extend the existing counter corpus, without writing any prescription, sale, or review. */
export async function openJourney9(baseURL: string | undefined) {
  const connectionString = localDatabase(baseURL);
  const preflight = new Client({ connectionString });
  await preflight.connect();
  try {
    const { rows } = await preflight.query<{ safe: boolean }>(
      'SELECT NOT rolsuper AND NOT rolbypassrls AS safe FROM pg_roles WHERE rolname = current_user'
    );
    if (rows[0]?.safe !== true) throw new Error('Journey 9 must run with row-level security.');
  } finally {
    await preflight.end();
  }

  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  const tenant = <T>(run: (tx: ScopedDb) => Promise<T>) =>
    db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.is_platform_admin', 'false', true),
        set_config('app.current_organization_id', ${organizationId}, true)`;
      return run(tx as unknown as ScopedDb);
    });
  const suffix = randomUUID().slice(0, 8);
  const patientId = `journey9-patient-${suffix}`;
  const patientName = `Synthetic Journey Nine ${suffix}`;
  const directions = `Synthetic directions ${suffix}`;
  const readStock = () =>
    tenant(async (tx) => {
      const rows = await tx.pharmacyStockBalance.groupBy({
        by: ['branchId'],
        where: {
          organizationId,
          branchId: { in: [branchId, otherBranchId] },
          disposition: 'AVAILABLE',
          lot: { manufacturingBatchId: medicines.rx.batchId },
        },
        _sum: { onHandUnits: true },
      });
      return Object.fromEntries(rows.map((row) => [row.branchId, row._sum.onHandUnits ?? 0]));
    });

  try {
    const validFrom = new Date('2026-09-01');
    const validTo = new Date('2040-01-01');
    const ruleSet = 'jurisdiction_pharmacy_journey_9';
    const reviewBranch = await tenant(async (tx) => {
      // These are existing product grants on the disposable actors only. The
      // pharmacist can work a till, and the second pharmacist can identify the patient.
      await tx.organizationRolePermission.createMany({
        data: [
          { organizationRoleId: pharmacistRoleId, capability: 'pharmacy:counter' },
          { organizationRoleId: pharmacistRoleId, capability: 'pharmacy:prescriptions' },
          { organizationRoleId: sop.pharmacistRoleId, capability: 'pharmacy:prescriptions' },
        ].map((grant) => ({ ...grant, organizationId, effect: 'ALLOW' as const })),
        skipDuplicates: true,
      });
      return tx.pharmacyBranch.findUniqueOrThrow({
        where: { organizationId_id: { organizationId, id: branchId } },
      });
    });
    // The jurisdiction catalog is platform-owned. The role remains NOBYPASSRLS,
    // and platform context is confined to this one synthetic catalog insertion.
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
      await tx.jurisdictionRuleSet.createMany({
        data: {
          id: ruleSet,
          code: 'PHARMACY-JOURNEY-9',
          version: 1,
          effectiveFrom: validFrom,
          licenceCategories: { provisional: false, values: ['PHARMACY'] },
          permittedSchedules: { provisional: false, values: ['RX'] },
          prescriptionOnlyClasses: { provisional: false, values: [] },
          prescriptionRetentionDays: { provisional: false, values: {} },
          controlledRegisterFlags: { provisional: false, values: {} },
          pharmacistCoverageRule: {
            provisional: false,
            values: {
              presenceHours: {
                timeZone: 'Asia/Karachi',
                windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00' }],
              },
            },
          },
          recordRetentionByClass: { provisional: false, values: {} },
        },
        skipDuplicates: true,
      });
    });
    await tenant(async (tx) => {
      const { addressLine, city, provinceCode } = reviewBranch;
      await tx.pharmacyBranch.createMany({
        data: {
          id: otherBranchId,
          organizationId,
          code: 'PCE-J9',
          name: 'Journey Nine Second Branch',
          addressLine,
          city,
          provinceCode,
        },
        skipDuplicates: true,
      });
      await tx.branchRegulatoryProfile.createMany({
        data: [branchId, otherBranchId].map((id) => ({
          organizationId,
          branchId: id,
          version: 1,
          effectiveFrom: validFrom,
          provinceCode,
          jurisdictionRuleSetId: ruleSet,
          premises: { addressLine, city },
          licenceCategory: 'PHARMACY',
          licenceNumber: `SYNTHETIC-${id}`,
          licenceValidFrom: validFrom,
          licenceValidTo: validTo,
          licenceEvidenceFileRef: 'evidence://journey-9/synthetic-licence',
          permittedSchedules: ['RX'],
          qualifiedPersonRegistration: 'SYNTHETIC-QP-J9',
          qualifiedPersonValidFrom: validFrom,
          qualifiedPersonValidTo: validTo,
          qualifiedPersonCoverageRosterRef: 'evidence://journey-9/synthetic-roster',
          fiscalStatus: 'REGISTERED',
          retentionPolicy: {},
        })),
        skipDuplicates: true,
      });
      await tx.pharmacyStockLocation.createMany({
        data: {
          id: otherLocationId,
          organizationId,
          branchId: otherBranchId,
          code: 'J9-STORE',
          name: 'Journey Nine Stock',
          kind: 'STORE',
        },
        skipDuplicates: true,
      });
      if (
        !(await tx.pharmacyInventoryLot.findFirst({
          where: { organizationId, branchId: otherBranchId, supplierInvoiceRef: otherInvoice },
          select: { id: true },
        }))
      ) {
        const rx = medicines.rx;
        await receiveLot(
          tx,
          { organizationId, branchId: otherBranchId, actorId: adminId },
          {
            manufacturingBatchId: rx.batchId,
            packLevelId: rx.packLevelIds.box,
            stockLocationId: otherLocationId,
            unitsPerPack: rx.unitsPerPack,
            supplierName: 'Journey Nine Synthetic Supplier',
            supplierInvoiceRef: otherInvoice,
            unitCostMinor: 250,
            printedMrpMinor: rx.printedMrpMinor,
            receivedExpiresAt: new Date('2028-06-30'),
            receivedExpiryPrecision: 'DAY',
            quantityUnits: rx.unitsPerPack,
            idempotencyKey: otherInvoice,
            receivedAt: validFrom,
          }
        );
      }
      await tx.pharmacyPatient.create({
        data: { id: patientId, organizationId, displayName: patientName },
      });
      await tx.patientConsent.create({
        data: {
          organizationId,
          patientId,
          purpose: 'DISPENSING',
          channel: 'IN_PERSON',
          version: 1,
          granted: true,
          recordedByUserId: adminId,
        },
      });
    });
    return { patientId, patientName, directions, tenant, readStock, close: () => db.$disconnect() };
  } catch (error) {
    await db.$disconnect();
    throw error;
  }
}

export const syntheticPrescriptionImage = {
  name: 'synthetic-journey-9.png',
  mimeType: 'image/png',
  // Empty synthetic 16×20 image. No patient data or real prescription.
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAUCAIAAAALACogAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAIUlEQVQokWP4TyJgGNVABGAgRhEyGNVADGAgStX/Ea4BAMGOvG4rJbPbAAAAAElFTkSuQmCC',
    'base64'
  ),
};
