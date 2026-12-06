import { PrismaPg } from '@prisma/adapter-pg';
import { hash } from 'bcryptjs';
import pg from 'pg';

import { syncPlatformCatalog } from '../../../prisma/catalog-sync';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { receiveLot } from '../../../src/lib/pharmacy/stock-ledger';
import type { ScopedDb } from '../../../src/lib/tenancy/scoped-db';

/** Executed with Bun so Playwright's CommonJS transform never loads the Prisma ESM client. */
async function seedJourney(org: string, password: string) {
  if (!/^journey-17-[a-f0-9]{16}$/.test(org) || !password)
    throw new Error('Expected a fresh Journey 17 fixture identifier and synthetic password.');
  const configured = process.env.PHARMACY_JOURNEY_17_DATABASE_URL;
  if (!configured) throw new Error('PHARMACY_JOURNEY_17_DATABASE_URL is required.');
  const url = new URL(configured);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/pharmacy_journey17_e2e' ||
    !url.port ||
    ['5432', '6432'].includes(url.port) ||
    url.search ||
    url.hash ||
    !process.env.DATABASE_URL ||
    new URL(process.env.DATABASE_URL).href !== url.href
  ) {
    throw new Error('Journey 17 requires the same dedicated loopback database as the local app.');
  }

  const pool = new pg.Pool({ connectionString: url.href });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const check = await pool.query<{ safe: boolean }>(
      `SELECT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AS safe
       FROM pg_roles WHERE rolname = current_user`
    );
    if (!check.rows[0]?.safe) throw new Error('Use the RLS-enforced application role.');
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
        // Both Chromium projects may provision at the same time.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(171717)`;
        const catalog = await syncPlatformCatalog(tx);
        await tx.organization.create({
          data: {
            id: org,
            slug: org,
            legalName: 'Journey 17 Synthetic Pharmacy',
            displayName: 'Journey 17 Synthetic Pharmacy',
            vertical: 'PHARMACY',
            status: 'ACTIVE',
            activatedAt: new Date(),
            timezone: 'Asia/Karachi',
            currency: 'PKR',
            seatLimit: 4,
            requireApprovalAuthenticator: false,
          },
        });
        for (const key of ['pharmacy-core', 'pharmacy-inventory']) {
          const moduleId = catalog.moduleIds.get(key);
          if (!moduleId) throw new Error(`Missing module ${key}`);
          await tx.organizationModule.create({ data: { organizationId: org, moduleId } });
        }
      },
      { timeout: 30_000 }
    );

    const passwordHash = await hash(password, 10);
    return await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_organization_id', ${org}, true)`;
      await tx.organizationDepartment.create({
        data: { organizationId: org, key: 'pharmacy', name: 'Pharmacy' },
      });
      const clerk = { id: `${org}-clerk`, email: 'clerk@journey17.invalid', name: 'Stock clerk' };
      const signer = {
        id: `${org}-signer`,
        email: 'signer@journey17.invalid',
        name: 'Stock supervisor',
      };
      for (const person of [clerk, signer]) {
        await tx.user.create({
          data: {
            ...person,
            organizationId: org,
            department: 'pharmacy',
            title: person.name,
            password: passwordHash,
            role: 'EMPLOYEE',
            status: 'ACTIVE',
          },
        });
        await tx.userPermissionOverride.create({
          data: {
            organizationId: org,
            userId: person.id,
            capability: 'pharmacy:inventory',
            effect: 'ALLOW',
            reason: 'Journey 17 synthetic stock staff',
          },
        });
      }

      const medicine = await tx.medicine.create({
        data: {
          organizationId: org,
          productName: 'Journey 17 Test Tablets',
          productFamily: 'PHARMACEUTICAL',
          saleable: true,
          presentations: { create: { organizationId: org, presentation: 'Tablet' } },
        },
        include: { presentations: true },
      });
      const pack = await tx.packLevel.create({
        data: {
          organizationId: org,
          presentationId: medicine.presentations[0]!.id,
          versionGroupId: `${org}-pack`,
          version: 1,
          level: 'BOX',
          unitsPerParent: 10,
          effectiveFrom: new Date(),
        },
      });
      const expiry = new Date();
      expiry.setUTCFullYear(expiry.getUTCFullYear() + 2);

      async function stockBranch(code: string, name: string, openingUnits: number) {
        const branch = await tx.pharmacyBranch.create({
          data: {
            organizationId: org,
            code,
            name,
            city: 'Karachi',
            provinceCode: 'SD',
            addressLine: '1 Fixture Lane',
            active: true,
          },
        });
        await tx.pharmacyBranchAssignment.createMany({
          data: (code === 'MAIN' ? [clerk, signer] : [signer]).map((person) => ({
            organizationId: org,
            branchId: branch.id,
            userId: person.id,
          })),
        });
        const location = await tx.pharmacyStockLocation.create({
          data: {
            organizationId: org,
            branchId: branch.id,
            code: 'SHELF',
            name: `${name} shelf`,
            kind: 'STORE',
          },
        });
        await tx.pharmacyBranch.update({
          where: { id: branch.id },
          data: { defaultStockLocationId: location.id },
        });
        const batch = await tx.pharmacyManufacturingBatch.create({
          data: {
            organizationId: org,
            medicineId: medicine.id,
            batchNumber: `J17-${code}`,
            expiresAt: expiry,
          },
        });
        const { lot } = await receiveLot(
          tx as unknown as ScopedDb,
          { organizationId: org, branchId: branch.id, actorId: signer.id },
          {
            manufacturingBatchId: batch.id,
            packLevelId: pack.id,
            stockLocationId: location.id,
            unitsPerPack: 10,
            quantityUnits: openingUnits,
            supplierName: 'Journey 17 Fixture Supplier',
            supplierInvoiceRef: `J17-INVOICE-${code}`,
            unitCostMinor: 125,
            printedMrpMinor: 2500,
            receivedExpiresAt: expiry,
            receivedExpiryPrecision: 'DAY',
            receivedAt: new Date(),
            idempotencyKey: `${org}-receipt-${code}`,
          }
        );
        return {
          id: branch.id,
          label: `${name} · Karachi`,
          locationId: location.id,
          positionLabel: `${medicine.productName} · batch J17-${code} · ${location.name}`,
          lotId: lot.id,
        };
      }

      const main = await stockBranch('MAIN', 'Main branch', 50);
      const annex = await stockBranch('ANNEX', 'Annex branch', 70);
      return { clerk, signer, main, annex, productId: medicine.id };
    });
  } finally {
    await db.$disconnect();
    await pool.end();
  }
}

export type JourneyFixture = Awaited<ReturnType<typeof seedJourney>>;

if (import.meta.main) {
  const org = process.argv[2];
  console.log(JSON.stringify(await seedJourney(org ?? '', process.env.JOURNEY_17_PASSWORD ?? '')));
}
