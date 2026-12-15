/** @vitest-environment node */
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  pharmacyRegulatoryFixture,
  retirePharmacyRegulatoryRules,
} from '@/lib/test-support/pharmacy-regulatory';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { assertBranchTransferAllowed, branchTransfersEnabled } from './branch-transfer-policy';

const testUrl = process.env.TEST_DATABASE_URL;
if (testUrl) process.env.DATABASE_URL = testUrl;

describe.skipIf(!testUrl)('branch transfer policy with restricted PostgreSQL access', () => {
  let tenancy: typeof import('@/lib/tenancy/scoped-db');
  const organizationId = randomUUID();
  const otherOwner = randomUUID();
  const fromBranchId = randomUUID();
  const toBranchId = randomUUID();
  const otherBranch = randomUUID();
  const sourceLot = randomUUID();
  const controlledLot = randomUUID();
  const receivingLot = randomUUID();
  const foreignLot = randomUUID();
  // All three premises share one jurisdiction. Its append-only row must be
  // identifiable as a fixture and closed before other suites read published rules.
  const { rules } = pharmacyRegulatoryFixture(fromBranchId);
  const start = new Date('2026-12-02T00:00:00Z');
  const expiry = new Date('2027-01-01T00:00:00Z');
  const at = new Date('2026-12-01T19:00:00Z'); // Midnight in Karachi.
  const input = {
    organizationId,
    fromBranchId,
    toBranchId,
    at,
    sourceLotIds: [sourceLot],
    requireSwitch: true,
  };

  beforeAll(async () => {
    tenancy = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    await tenancy.withPlatformDb(async (db) => {
      await db.organization.createMany({
        data: [organizationId, otherOwner].map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic pharmacy',
          displayName: 'Synthetic pharmacy',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          timezone: 'Asia/Karachi',
          pharmacyBranchTransfersEnabled: true,
        })),
      });
      await db.jurisdictionRuleSet.create({ data: rules });
    });

    for (const [owner, branchId, licenceNumber, lots] of [
      [
        organizationId,
        fromBranchId,
        'SYN-FROM',
        [
          [sourceLot, false],
          [controlledLot, true],
        ],
      ],
      [organizationId, toBranchId, 'SYN-TO', [[receivingLot, false]]],
      [otherOwner, otherBranch, 'SYN-FOREIGN', [[foreignLot, false]]],
    ] as const) {
      await tenancy.withTenantDb(owner, async (db) => {
        const premises = { addressLine: '1 Test Road', city: 'Test City' };
        await db.pharmacyBranch.create({
          data: {
            id: branchId,
            organizationId: owner,
            code: branchId,
            name: 'Fixture branch',
            provinceCode: 'PB',
            ...premises,
          },
        });
        for (const version of [1, 2]) {
          await db.branchRegulatoryProfile.create({
            data: {
              organizationId: owner,
              branchId,
              version,
              provinceCode: 'PB',
              jurisdictionRuleSetId: rules.id,
              effectiveFrom: version === 1 ? start : expiry,
              effectiveTo: version === 1 ? expiry : null,
              premises,
              licenceCategory: 'SYNTHETIC',
              licenceNumber: version === 1 ? licenceNumber : licenceNumber + '-RENEWED',
              licenceValidFrom: version === 1 ? start : expiry,
              licenceValidTo: version === 1 ? expiry : new Date('2028-01-01T00:00:00Z'),
              licenceEvidenceFileRef: 'synthetic-evidence',
              permittedSchedules: [],
              qualifiedPersonRegistration: 'SYN-QP',
              qualifiedPersonValidFrom: start,
              qualifiedPersonValidTo: expiry,
              qualifiedPersonCoverageRosterRef: 'synthetic-roster',
              fiscalStatus: 'SYNTHETIC',
              retentionPolicy: {},
            },
          });
        }
        for (const [id, controlled] of lots) {
          const medicine = await db.medicine.create({
            data: {
              organizationId: owner,
              productName: 'Synthetic medicine ' + id,
              productFamily: 'PHARMACEUTICAL',
              controlled,
              presentations: {
                create: { organizationId: owner, presentation: 'Synthetic tablets' },
              },
            },
            include: { presentations: true },
          });
          const pack = await db.packLevel.create({
            data: {
              organizationId: owner,
              presentationId: medicine.presentations[0]!.id,
              versionGroupId: id,
              version: 1,
              level: 'STRIP',
              unitsPerParent: 10,
              effectiveFrom: start,
            },
          });
          const batch = await db.pharmacyManufacturingBatch.create({
            data: {
              organizationId: owner,
              medicineId: medicine.id,
              batchNumber: 'SYN-' + id,
              expiresAt: expiry,
              expiryPrecision: 'DAY',
            },
          });
          await db.pharmacyInventoryLot.create({
            data: {
              id,
              organizationId: owner,
              branchId,
              manufacturingBatchId: batch.id,
              packLevelId: pack.id,
              unitsPerPack: 10,
              supplierName: 'Synthetic supplier',
              supplierInvoiceRef: 'SYN-' + id,
              unitCostMinor: 500,
              printedMrpMinor: 1000,
              receivedExpiresAt: expiry,
              receivedExpiryPrecision: 'DAY',
              receivedAt: at,
            },
          });
        }
      });
    }
  }, 60_000);

  afterAll(async () => {
    await retirePharmacyRegulatoryRules(tenancy.withPlatformDb, [rules.id]);
  });

  it('reads the owner switch and resolves the current licence versions at the workspace day boundary', async () => {
    await tenancy.withTenantDb(organizationId, async (db) => {
      await expect(branchTransfersEnabled(db, organizationId)).resolves.toBe(true);
      await expect(branchTransfersEnabled(db, otherOwner)).resolves.toBe(false);
      await expect(assertBranchTransferAllowed(db, input)).resolves.toEqual({
        from: { branchId: fromBranchId, licenceNumber: 'SYN-FROM' },
        to: { branchId: toBranchId, licenceNumber: 'SYN-TO' },
      });
      await expect(
        assertBranchTransferAllowed(db, { ...input, at: new Date(at.getTime() - 1) })
      ).rejects.toMatchObject({ reason: 'SENDING_PREMISES_NOT_LICENSED' });
      await expect(assertBranchTransferAllowed(db, { ...input, at: expiry })).resolves.toEqual({
        from: { branchId: fromBranchId, licenceNumber: 'SYN-FROM-RENEWED' },
        to: { branchId: toBranchId, licenceNumber: 'SYN-TO-RENEWED' },
      });
    });
  });

  it('refuses foreign premises, foreign stock, wrong-branch stock, and controlled stock', async () => {
    await tenancy.withTenantDb(organizationId, async (db) => {
      await expect(
        assertBranchTransferAllowed(db, { ...input, toBranchId: otherBranch })
      ).rejects.toMatchObject({ reason: 'BRANCH_NOT_SAME_OWNER' });
      for (const id of [foreignLot, receivingLot]) {
        await expect(
          assertBranchTransferAllowed(db, { ...input, sourceLotIds: [id] })
        ).rejects.toMatchObject({ reason: 'BRANCH_NOT_SAME_OWNER' });
      }
      await expect(
        assertBranchTransferAllowed(db, { ...input, sourceLotIds: [sourceLot, controlledLot] })
      ).rejects.toMatchObject({ reason: 'CONTROLLED_DRUG_TRANSFER' });
    });
  });
});
