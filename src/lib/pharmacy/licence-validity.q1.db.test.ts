// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { expect, it } from 'vitest';
import { pharmacyRegulatoryFixture } from '@/lib/test-support/pharmacy-regulatory';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { readLicenceRenewalReminders } from './licence-renewal-operations';
import { storedPharmacyOperationDenial } from './regulatory';

const runtimeUrl = process.env.TEST_DATABASE_URL;

it.runIf(runtimeUrl)(
  'uses the persisted workspace day for counter readiness and renewal reminders',
  async () => {
    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl }) });
    const org = randomUUID();
    const branch = randomUUID();
    const rollback = new Error('Roll back the synthetic fixture');
    const timeZone = 'Asia/Karachi';
    try {
      await expect(
        client.$transaction(async (tx) => {
          const roles = await tx.$queryRaw<
            Array<{ rolsuper: boolean; rolbypassrls: boolean }>
          >`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
          expect(roles).toEqual([{ rolsuper: false, rolbypassrls: false }]);
          await tx.$queryRaw`SELECT set_config('app.is_platform_admin','true',true)`;
          await tx.organization.create({
            data: {
              id: org,
              slug: org,
              legalName: 'Q1 fixture',
              displayName: 'Q1 fixture',
              vertical: 'PHARMACY',
              status: 'ACTIVE',
              deploymentMode: 'SHARED',
              timezone: timeZone,
            },
          });
          const { rules, profile } = pharmacyRegulatoryFixture(branch);
          const from = new Date('2026-01-01T00:00:00Z');
          const to = new Date('2026-12-31T00:00:00Z');
          await tx.jurisdictionRuleSet.create({ data: { ...rules, effectiveFrom: from } });
          await tx.$queryRaw`SELECT set_config('app.is_platform_admin','false',true),set_config('app.current_organization_id',${org},true)`;
          await tx.pharmacyBranch.create({
            data: {
              id: branch,
              organizationId: org,
              code: 'Q1',
              name: 'Test branch',
              provinceCode: 'PB',
              ...profile.premises,
            },
          });
          await tx.branchRegulatoryProfile.create({
            data: {
              ...profile,
              organizationId: org,
              effectiveFrom: from,
              licenceValidFrom: from,
              qualifiedPersonValidFrom: from,
              licenceValidTo: to,
              qualifiedPersonValidTo: to,
            },
          });
          const db = tx as ScopedDb;
          for (const [instant, denial, daysLeft] of [
            ['2026-12-31T23:59:00+05:00', null, 0],
            ['2027-01-01T00:00:00+05:00', 'LICENCE_INVALID', -1],
          ] as const) {
            const at = new Date(instant);
            expect(
              await storedPharmacyOperationDenial(db, org, branch, {
                name: 'pharmacy.sale.create',
                at,
              })
            ).toBe(denial);
            const reminders = await readLicenceRenewalReminders(db, {
              organizationId: org,
              branchId: branch,
              at,
              timeZone,
            });
            expect(reminders.map((row) => row.daysLeft)).toEqual([daysLeft, daysLeft]);
          }
          throw rollback;
        })
      ).rejects.toBe(rollback);
    } finally {
      await client.$disconnect();
    }
  }
);
