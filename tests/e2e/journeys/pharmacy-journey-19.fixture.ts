import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import type { ScopedDb } from '../../../src/lib/tenancy/scoped-db';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const prefix = 'pharmacy_journey_19';
export const organizationId = PHARMACY_E2E.organizationId;
export const branch = { id: `${prefix}_branch`, name: 'Harbour Journey 19 E2E' };
export const shelf = { id: `${prefix}_shelf`, name: 'Journey 19 shelf' };
export const actor = {
  safety: {
    id: `${prefix}_safety`,
    name: 'Journey 19 Safety Officer',
    email: 'safety@journey19.invalid',
    capability: 'pharmacy:safety',
  },
  inventory: {
    id: `${prefix}_inventory`,
    name: 'Journey 19 Inventory Controller',
    email: 'inventory@journey19.invalid',
    capability: 'pharmacy:inventory',
  },
};
const medicines = PHARMACY_E2E.medicines;
const subjects = {
  placement: { ...medicines.rx, pack: medicines.rx.packLevelIds.box },
  desktop: { ...medicines.otc, pack: medicines.otc.packLevelIds.box },
  mobile: { ...medicines.syrup, pack: medicines.syrup.packLevelIds.bottle },
};
type Variant = keyof typeof subjects;

export function subjectFor(variant: Variant) {
  return {
    ...subjects[variant],
    counterName: variant === 'desktop' ? medicines.otc.brandName : subjects[variant].name,
    batchId: `${prefix}_batch_${variant}`,
    batchNumber: `J19-${variant.toUpperCase()}`,
  };
}

function localDatabaseUrl(): string {
  const target = new URL(resolvePharmacyE2eDatabaseUrl());
  if (process.env.STAGING_DEMO_SEED === '1' || target.hostname !== '127.0.0.1' || target.search) {
    throw new Error('Journey 19 requires a directly addressed, disposable loopback database.');
  }
  return target.href;
}

export async function withJourneyDb<T>(read: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: localDatabaseUrl() });
  await db.connect();
  try {
    await db.query('BEGIN READ ONLY');
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'true', true)",
      [organizationId]
    );
    return await read(db);
  } finally {
    await db.end();
  }
}

// The Playwright transform loads specs as CommonJS. Use the existing tsx
// runner for the ESM Prisma client, as in the pharmacy counter seed lane.
export async function seedJourney(variant: Variant): Promise<string> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      'node_modules/tsx/dist/cli.mjs',
      '--tsconfig',
      'scripts/tsconfig.json',
      resolve('tests/e2e/journeys/pharmacy-journey-19.fixture.ts'),
      '--seed-journey-19',
      variant,
    ],
    { timeout: 30_000 }
  );
  return stdout.trim();
}

async function seed(variant: Variant): Promise<string> {
  const databaseUrl = localDatabaseUrl();
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('First seed the disposable pharmacy counter workspace.');
  const [{ PrismaPg }, { PrismaClient }, { hashSync }, { quarantinePart }, { receiveLot }] =
    await Promise.all([
      import('@prisma/adapter-pg'),
      import('../../../src/generated/prisma/client'),
      import('bcryptjs'),
      import('../../../src/lib/pharmacy/inventory-operations'),
      import('../../../src/lib/pharmacy/stock-ledger'),
    ]);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  const subject = subjectFor(variant);
  const now = Date.now();
  const day = 86_400_000;
  const effectiveFrom = new Date('2025-01-01T00:00:00.000Z');
  const validTo = new Date('2040-01-01T00:00:00.000Z');
  const passwordHash = hashSync(password, 10);
  try {
    return await prisma.$transaction(
      async (db) => {
        await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${prefix}))::text`;
        await db.$executeRaw`SELECT set_config('app.current_organization_id', ${organizationId}, true),
        set_config('app.is_platform_admin', 'true', true)`;
        const premises = { addressLine: '19 Synthetic Road', city: 'Karachi' };
        await db.pharmacyBranch.upsert({
          where: { id: branch.id },
          create: { ...branch, ...premises, organizationId, code: 'J19', provinceCode: 'SD' },
          update: {},
        });
        await db.pharmacyStockLocation.upsert({
          where: { id: shelf.id },
          create: { ...shelf, organizationId, branchId: branch.id, code: 'J19-S', kind: 'STORE' },
          update: {},
        });
        await db.pharmacyBranch.update({
          where: { id: branch.id },
          data: { defaultStockLocationId: shelf.id },
        });
        const ruleId = `${prefix}_rules`;
        if (!(await db.jurisdictionRuleSet.findUnique({ where: { id: ruleId } }))) {
          await db.jurisdictionRuleSet.create({
            data: {
              id: ruleId,
              code: 'JOURNEY-19-E2E',
              version: 1,
              effectiveFrom,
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
          });
        }
        const profileId = `${prefix}_profile`;
        if (!(await db.branchRegulatoryProfile.findUnique({ where: { id: profileId } }))) {
          await db.branchRegulatoryProfile.create({
            data: {
              id: profileId,
              organizationId,
              branchId: branch.id,
              version: 1,
              effectiveFrom,
              provinceCode: 'SD',
              jurisdictionRuleSetId: ruleId,
              premises,
              licenceCategory: 'PHARMACY',
              licenceNumber: 'SYNTHETIC-J19',
              licenceValidFrom: effectiveFrom,
              licenceValidTo: validTo,
              licenceEvidenceFileRef: 'evidence://journey-19/licence',
              permittedSchedules: ['RX'],
              qualifiedPersonRegistration: 'SYNTHETIC-QP-J19',
              qualifiedPersonValidFrom: effectiveFrom,
              qualifiedPersonValidTo: validTo,
              qualifiedPersonCoverageRosterRef: 'evidence://journey-19/roster',
              fiscalStatus: 'REGISTERED',
              retentionPolicy: {},
            },
          });
        }
        for (const person of Object.values(actor)) {
          await db.organizationRole.upsert({
            where: { id: person.id },
            update: {},
            create: {
              id: person.id,
              organizationId,
              key: person.id,
              name: person.name,
              permissions: { create: { organizationId, capability: person.capability } },
            },
          });
          await db.user.upsert({
            where: { id: person.id },
            update: { password: passwordHash },
            create: {
              id: person.id,
              name: person.name,
              email: person.email,
              organizationId,
              organizationRoleId: person.id,
              password: passwordHash,
              department: 'LEADERSHIP',
              title: person.name,
              role: 'EMPLOYEE',
            },
          });
        }
        for (const userId of [actor.safety.id, actor.inventory.id, PHARMACY_E2E.cashierId]) {
          for (const branchId of [branch.id, PHARMACY_E2E.branchId]) {
            const key = { organizationId, branchId, userId };
            await db.pharmacyBranchAssignment.upsert({
              where: { organizationId_branchId_userId: key },
              create: key,
              update: { active: true },
            });
          }
        }

        await db.$executeRaw`SELECT set_config('app.is_platform_admin', 'false', true)`;
        const ledgerDb = db as unknown as ScopedDb;
        const batch = await db.pharmacyManufacturingBatch.upsert({
          where: { id: subject.batchId },
          update: {},
          create: {
            id: subject.batchId,
            organizationId,
            medicineId: subject.id,
            batchNumber: subject.batchNumber,
            expiresAt: new Date(now + 45 * day),
          },
        });
        const scope = { organizationId, branchId: branch.id, actorId: PHARMACY_E2E.adminId };
        let lot = await db.pharmacyInventoryLot.findFirst({
          where: { organizationId, branchId: branch.id, manufacturingBatchId: batch.id },
        });
        if (!lot) {
          ({ lot } = await receiveLot(ledgerDb, scope, {
            manufacturingBatchId: batch.id,
            packLevelId: subject.pack,
            stockLocationId: shelf.id,
            unitsPerPack: subject.unitsPerPack,
            supplierName: 'Journey 19 Synthetic Supplier',
            supplierInvoiceRef: subject.batchNumber,
            unitCostMinor: 100,
            printedMrpMinor: subject.printedMrpMinor,
            receivedExpiresAt: batch.expiresAt!,
            receivedExpiryPrecision: 'DAY',
            quantityUnits:
              variant === 'placement' ? subject.unitsPerPack : subject.unitsPerPack * 2,
            idempotencyKey: `${batch.id}:receive`,
            receivedAt: new Date(now - day),
          }));
          if (variant !== 'placement') {
            await quarantinePart(
              ledgerDb,
              { ...scope, actorId: actor.inventory.id },
              {
                inventoryLotId: lot.id,
                stockLocationId: shelf.id,
                units: subject.unitsPerPack,
                reason: 'Synthetic expiry handling hold',
                idempotencyKeyPrefix: `${batch.id}:expiry`,
                cause: 'EXPIRY',
                hold: 'EXPIRY',
              }
            );
          }
        }
        if (variant !== 'placement') {
          // There is no working UI for placing a manual safety hold on develop.
          // Establish the genuine ledger precondition so the downstream screens still get tested.
          const available = await db.pharmacyStockBalance.findFirst({
            where: { inventoryLotId: lot.id, stockLocationId: shelf.id, disposition: 'AVAILABLE' },
          });
          if (available?.onHandUnits === subject.unitsPerPack)
            await quarantinePart(
              ledgerDb,
              { ...scope, actorId: actor.safety.id },
              {
                inventoryLotId: lot.id,
                stockLocationId: shelf.id,
                units: subject.unitsPerPack,
                reason: 'Synthetic packaging review',
                idempotencyKeyPrefix: `${batch.id}:${randomUUID()}`,
              }
            );
        }
        return lot.id;
      },
      { timeout: 25_000 }
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[2] === '--seed-journey-19') {
  const variant = process.argv[3];
  if (variant !== 'placement' && variant !== 'desktop' && variant !== 'mobile')
    throw new Error('Expected placement, desktop, or mobile synthetic fixture.');
  void seed(variant)
    .then((id) => console.log(id))
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
