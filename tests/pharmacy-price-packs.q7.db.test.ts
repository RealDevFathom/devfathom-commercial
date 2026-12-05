// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const suite = runtimeUrl && ownerUrl ? describe : describe.skip;

suite('Q7 pack price display on PostgreSQL', () => {
  it('reads current nested and standalone packs without changing their pack prices', async () => {
    assertDisposableRlsDatabase(runtimeUrl!);
    assertDisposableRlsDatabase(ownerUrl!);
    process.env.DATABASE_URL = runtimeUrl!;
    const owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const organizationId = `q7-${randomUUID()}`;
    const actorId = 'q7-fixture';
    const scope = { organizationId, actorId };
    const at = new Date('2025-01-01T00:00:00Z');
    try {
      const {
        rows: [role],
      } = await owner.query(
        `SELECT rolsuper, rolbypassrls, current_setting('server_version_num')::int / 10000 AS major
         FROM pg_roles WHERE rolname = current_user`
      );
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false, major: 16 });
      await owner.query(`SELECT set_config('app.is_platform_admin', 'true', false)`);
      await owner.query(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", status, "updatedAt")
         VALUES ($1, $1, 'Synthetic Q7 Pharmacy', 'Synthetic Q7 Pharmacy', 'ACTIVE', now())`,
        [organizationId]
      );
    } finally {
      await owner.end();
    }

    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    const { priceIntelligence } = await import('@/lib/pharmacy/pricing');
    const { db } = await import('@/lib/db');
    try {
      await withTenantDb(
        organizationId,
        async (tx) => {
          const [role] =
            (await tx.$queryRaw`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`) as object[];
          expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
          const medicine = await tx.medicine.create({
            data: { productName: 'Synthetic Q7 Tablet', productFamily: 'PHARMACEUTICAL' },
          });
          const addPricedPack = async (
            label: string,
            boxSize: number,
            stripSize?: number,
            legacyUnitSize?: number
          ) => {
            const { id: presentationId } = await tx.presentation.create({
              data: { medicineId: medicine.id, dosageForm: 'Tablet', presentation: label },
            });
            const addLevel = (level: string, unitsPerParent: number, parentPackLevelId?: string) =>
              tx.packLevel.create({
                data: {
                  presentationId,
                  level,
                  unitsPerParent,
                  parentPackLevelId,
                  versionGroupId: randomUUID(),
                  version: 1,
                  effectiveFrom: at,
                },
              });
            const box = await addLevel('BOX', boxSize);
            if (stripSize !== undefined) {
              const strip = await addLevel('STRIP', stripSize, box.id);
              if (legacyUnitSize !== undefined) await addLevel('UNIT', legacyUnitSize, strip.id);
            }
            await tx.pharmacyPackPrice.create({
              data: {
                presentationId,
                packLevelId: box.id,
                mrpMinor: 20000,
                sellingPriceMinor: 17500,
                effectiveFrom: at,
                source: 'manual',
                createdById: actorId,
              },
            });
            return box.id;
          };
          const nestedId = await addPricedPack('Nested', 10, 10);
          const standaloneId = await addPricedPack('Standalone', 25);
          const legacyId = await addPricedPack('Legacy', 1, 10, 10);
          const missingId = await addPricedPack('Unspecified', 1);
          const { packRows } = await priceIntelligence(tx, scope);
          const byId = new Map(packRows.map((row) => [row.id, row]));
          expect(byId.get(nestedId)).toMatchObject({
            packConversion: { label: '1 box = 10 strips = 100 tablets', item: 'tablet' },
            units: 100,
            confirmedMrpMinor: 20000,
            sellingPriceMinor: 17500,
            amountMinor: -2500,
            mrpUnitMinor: 200,
            sellingUnitMinor: 175,
          });
          expect(byId.get(standaloneId)).toMatchObject({
            packConversion: { label: '1 box = 25 tablets', item: 'tablet' },
            units: 25,
            mrpUnitMinor: 800,
          });
          expect(byId.get(legacyId)).toMatchObject({
            packConversion: { label: '1 box = 10 strips = 100 tablets', item: 'tablet' },
            units: 100,
            mrpUnitMinor: 200,
          });
          expect(byId.get(missingId)).toMatchObject({
            units: null,
            confirmedMrpMinor: 20000,
            mrpUnitMinor: null,
            sellingUnitMinor: null,
          });
        },
        { userId: actorId, skipDrain: true }
      );
    } finally {
      await db.$disconnect();
    }
  });
});
