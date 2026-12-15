// @vitest-environment node

import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_RECEIPT_LAYOUT } from '@/lib/receipts/configuration';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  readPharmacyReceiptFormat,
  readPharmacyReceiptTaxIdentity,
  savePharmacyReceiptFormat,
} from './receipt-print';

const databaseUrl = process.env.TEST_DATABASE_URL;
const layout = {
  ...DEFAULT_RECEIPT_LAYOUT,
  paperWidth: 58 as const,
  headerText: 'Synthetic receipt',
};

type Scope = Parameters<typeof readPharmacyReceiptFormat>[1];
type Fixture = {
  db: ScopedDb;
  scope: Scope;
  sibling: Scope;
  inactive: Scope;
  other: (work: (db: ScopedDb, scope: Scope) => Promise<void>) => Promise<void>;
};

describe.skipIf(!databaseUrl)(
  'pharmacy receipt layout and identity (restricted PostgreSQL role)',
  () => {
    let tenancy: typeof import('@/lib/tenancy/scoped-db');

    beforeAll(async () => {
      process.env.DATABASE_URL = databaseUrl;
      tenancy = await import('@/lib/tenancy/scoped-db');
      await assertRlsEnforcingRole(tenancy.withPlatformDb);
    }, 60_000);

    async function fixture(run: (fixture: Fixture) => Promise<void>) {
      const organizationId = `receipt-test-${randomUUID()}`;
      const otherId = `receipt-test-${randomUUID()}`;
      const rollback = new Error('Roll back synthetic receipt fixture');
      try {
        await tenancy.withPlatformDb(async (platform) => {
          await platform.organization.createMany({
            data: [organizationId, otherId].map((id) => ({
              id,
              slug: id,
              displayName: 'Synthetic Receipt Pharmacy',
              legalName: 'Synthetic Receipt Pharmacy',
              vertical: 'PHARMACY',
              status: 'ACTIVE',
            })),
          });

          async function branch(db: ScopedDb, org: string, code: string, active = true) {
            const { id } = await db.pharmacyBranch.create({
              data: {
                organizationId: org,
                code,
                name: 'Synthetic Receipt Branch',
                active,
                addressLine: '1 Test Road',
                city: 'Test City',
                provinceCode: 'PB',
              },
            });
            return { organizationId: org, branchId: id };
          }

          const otherScope = await tenancy.withOrganizationDefaults(platform, otherId, (db) =>
            branch(db, otherId, 'FOREIGN')
          );
          await tenancy.withOrganizationDefaults(platform, organizationId, async (db) => {
            await run({
              db,
              scope: await branch(db, organizationId, 'MAIN'),
              sibling: await branch(db, organizationId, 'SIBLING'),
              inactive: await branch(db, organizationId, 'CLOSED', false),
              other: (work) =>
                tenancy.withOrganizationDefaults(platform, otherId, (foreignDb) =>
                  work(foreignDb, otherScope)
                ),
            });
          });
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
    }

    it('round-trips a branch layout, rejects a stale save, and does not write to a sibling branch', async () => {
      await fixture(async ({ db, scope, sibling }) => {
        const defaults = { layout: DEFAULT_RECEIPT_LAYOUT, revision: 0 };
        await expect(readPharmacyReceiptFormat(db, scope)).resolves.toEqual(defaults);
        const organizationId = scope.organizationId;
        await seedDepartments(db, [organizationId], ['LEADERSHIP']);
        const { id: actorId } = await db.user.create({
          data: {
            organizationId,
            name: 'Synthetic Manager',
            email: organizationId + '@example.invalid',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            title: 'Manager',
            department: 'LEADERSHIP',
          },
        });
        const change = { actorId, branchId: scope.branchId, revision: 0, layout };
        await expect(savePharmacyReceiptFormat(db, scope.organizationId, change)).resolves.toEqual({
          layout,
          revision: 1,
        });
        await expect(
          savePharmacyReceiptFormat(db, scope.organizationId, {
            ...change,
            layout: DEFAULT_RECEIPT_LAYOUT,
          })
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        await expect(readPharmacyReceiptFormat(db, scope)).resolves.toEqual({
          layout,
          revision: 1,
        });
        await expect(readPharmacyReceiptFormat(db, sibling)).resolves.toEqual(defaults);
      });
    }, 30_000);

    it('refuses missing, inactive, and other-business branches on both read and save', async () => {
      await fixture(async ({ db, scope, inactive, other }) => {
        const missing = { ...scope, branchId: 'synthetic-missing' };
        for (const blocked of [missing, inactive]) {
          await expect(readPharmacyReceiptFormat(db, blocked)).rejects.toMatchObject({
            code: 'NOT_FOUND',
          });
          await expect(
            savePharmacyReceiptFormat(db, blocked.organizationId, {
              actorId: 'synthetic-user',
              branchId: blocked.branchId,
              revision: 0,
              layout,
            })
          ).rejects.toMatchObject({ code: 'CONFLICT' });
        }

        await other(async (foreignDb, foreignScope) => {
          // The named branch really exists and is visible to its own business.
          await expect(readPharmacyReceiptFormat(foreignDb, foreignScope)).resolves.toMatchObject({
            revision: 0,
          });
          await expect(readPharmacyReceiptFormat(foreignDb, scope)).rejects.toMatchObject({
            code: 'NOT_FOUND',
          });
          await expect(
            readPharmacyReceiptFormat(foreignDb, {
              ...scope,
              organizationId: foreignScope.organizationId,
            })
          ).rejects.toMatchObject({ code: 'NOT_FOUND' });
          await expect(
            savePharmacyReceiptFormat(foreignDb, foreignScope.organizationId, {
              actorId: 'synthetic-user',
              branchId: scope.branchId,
              revision: 0,
              layout,
            })
          ).rejects.toMatchObject({ code: 'CONFLICT' });
        });
        await expect(readPharmacyReceiptFormat(db, scope)).resolves.toEqual({
          layout: DEFAULT_RECEIPT_LAYOUT,
          revision: 0,
        });
      });
    }, 30_000);

    it('selects the issued-day identity at local midnight without borrowing a neighboring or foreign profile', async () => {
      await fixture(async ({ db, scope, sibling, other }) => {
        const licenceValidFrom = new Date('2026-10-01T00:00:00Z');
        const licenceValidTo = new Date('2027-10-01T00:00:00Z');
        const cutover = new Date('2026-11-10T00:00:00Z');
        const localMidnight = new Date('2026-11-09T19:00:00Z');
        const prior = new Date(localMidnight.getTime() - 1);
        const profile = {
          ...scope,
          provinceCode: 'PB',
          jurisdictionRuleSetId: 'pk_pb_provisional_v1',
          premises: { addressLine: ' 10 Test Street ', city: ' Test City ', phone: ' Test phone ' },
          licenceCategory: 'Test category',
          licenceValidFrom,
          licenceValidTo,
          licenceEvidenceFileRef: 'synthetic-licence',
          permittedSchedules: [],
          qualifiedPersonRegistration: ' Test registration ',
          qualifiedPersonValidFrom: licenceValidFrom,
          qualifiedPersonValidTo: licenceValidTo,
          qualifiedPersonCoverageRosterRef: 'synthetic-roster',
          fiscalStatus: 'Test fiscal status',
          retentionPolicy: {},
        };
        await db.branchRegulatoryProfile.createMany({
          data: [
            {
              ...profile,
              version: 1,
              effectiveFrom: licenceValidFrom,
              effectiveTo: cutover,
              licenceNumber: ' OLD ',
              ntn: ' OLD-TAX ',
            },
            {
              ...profile,
              version: 2,
              effectiveFrom: cutover,
              licenceNumber: ' NEW ',
              ntn: ' NEW-TAX ',
            },
          ],
        });

        const zone = 'Asia/Karachi';
        await expect(readPharmacyReceiptTaxIdentity(db, scope, prior, zone)).resolves.toMatchObject(
          {
            licenceNumber: 'OLD',
            ntn: 'OLD-TAX',
          }
        );
        await expect(
          readPharmacyReceiptTaxIdentity(db, scope, localMidnight, zone)
        ).resolves.toEqual({
          address: '10 Test Street, Test City',
          phone: 'Test phone',
          licenceNumber: 'NEW',
          ntn: 'NEW-TAX',
          strn: null,
          provinceCode: 'PB',
          licenceValidFrom: licenceValidFrom.toISOString(),
          licenceValidTo: licenceValidTo.toISOString(),
          pharmacistRegistration: 'Test registration',
        });
        const absent = {
          address: null,
          phone: null,
          licenceNumber: null,
          ntn: null,
          strn: null,
          provinceCode: null,
          licenceValidFrom: null,
          licenceValidTo: null,
          pharmacistRegistration: null,
        };
        await expect(
          readPharmacyReceiptTaxIdentity(db, sibling, localMidnight, zone)
        ).resolves.toEqual(absent);
        await expect(
          readPharmacyReceiptTaxIdentity(db, scope, new Date('2026-09-01'), zone)
        ).resolves.toEqual(absent);
        await other(async (foreignDb) => {
          await expect(
            readPharmacyReceiptTaxIdentity(foreignDb, scope, localMidnight, zone)
          ).resolves.toEqual(absent);
        });
      });
    }, 30_000);
  }
);
