/** @vitest-environment node */
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { shiftPharmacyDay } from './business-day';
import { currentPharmacyBusinessDate, readPharmacyDayClock } from './business-day-clock';

const testUrl = process.env.TEST_DATABASE_URL;
if (testUrl) process.env.DATABASE_URL = testUrl;

describe.skipIf(!testUrl)('branch clock with restricted PostgreSQL access', () => {
  let tenancy: typeof import('@/lib/tenancy/scoped-db');
  const owner = randomUUID();
  const otherOwner = randomUUID();
  const lateBranch = randomUUID();
  const midnightBranch = randomUUID();
  const otherBranch = randomUUID();
  const start = shiftPharmacyDay(new Date().toISOString().slice(0, 10), 4);
  const history = [{ from: start, hour: 6 }];

  beforeAll(async () => {
    tenancy = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    await tenancy.withPlatformDb(async (db) => {
      await db.organization.createMany({
        data: [owner, otherOwner].map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic pharmacy',
          displayName: 'Synthetic pharmacy',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          timezone: 'UTC',
        })),
      });
    });
    for (const [organizationId, id, businessDayEndsAtHistory] of [
      [owner, lateBranch, history],
      [owner, midnightBranch, []],
      [otherOwner, otherBranch, history],
    ] as const) {
      await tenancy.withTenantDb(organizationId, (db) =>
        db.pharmacyBranch.create({
          data: {
            id,
            organizationId,
            code: id,
            name: 'Test branch',
            addressLine: '1 Test Road',
            city: 'Test City',
            provinceCode: 'PB',
            businessDayEndsAtHistory: [...businessDayEndsAtHistory],
          },
        })
      );
    }
  }, 60_000);

  it('uses each branch’s stored cutoff, with fallback for a missing or foreign branch', async () => {
    const at = new Date(start + 'T05:59:59.999Z');
    await tenancy.withTenantDb(owner, async (db) => {
      await expect(
        readPharmacyDayClock(db, { organizationId: owner, branchId: lateBranch })
      ).resolves.toEqual({ timeZone: 'UTC', dayEnd: history });
      await expect(
        currentPharmacyBusinessDate(db, { organizationId: owner, branchId: lateBranch }, at)
      ).resolves.toEqual(new Date(shiftPharmacyDay(start, -1)));
      for (const branchId of [midnightBranch, otherBranch, 'missing-branch']) {
        await expect(
          readPharmacyDayClock(db, { organizationId: owner, branchId })
        ).resolves.toEqual({ timeZone: 'UTC', dayEnd: [] });
        await expect(
          currentPharmacyBusinessDate(db, { organizationId: owner, branchId }, at)
        ).resolves.toEqual(new Date(start));
      }
      await expect(
        readPharmacyDayClock(db, { organizationId: otherOwner, branchId: otherBranch })
      ).resolves.toEqual({ timeZone: undefined, dayEnd: [] });
    });
  });
});
