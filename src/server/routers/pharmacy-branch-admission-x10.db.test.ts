/**
 * @vitest-environment node
 *
 * X10: branch admission on the onboarding, price, pack-label and supplier-skip procedures,
 * against migrated PostgreSQL with row level security as the restricted runtime role.
 *
 * The person under test is an EMPLOYEE with a custom role and an explicit admin:access grant,
 * assigned to ONE branch. The tenant owner (ADMIN, no organisation role) keeps every branch.
 *
 * Requires TEST_DATABASE_URL; skipped without it.
 */
import { randomBytes } from 'node:crypto';

import { beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn(async () => null) }));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;
const suffix = randomBytes(6).toString('hex');
const ORG = `x10_org_${suffix}`;
const A = `x10_branch_a_${suffix}`;
const B = `x10_branch_b_${suffix}`;
const BUYER = `x10_buyer_${suffix}`;
const OWNER = `x10_owner_${suffix}`;
const SUPPLIER = `x10_supplier_${suffix}`;
const roleOf = (id: string) => (id === OWNER ? 'ADMIN' : 'EMPLOYEE');

const BRANCH_REFUSAL = { code: 'FORBIDDEN' };

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
let routers: {
  onboarding: (typeof import('./pharmacy-onboarding'))['pharmacyOnboardingRouter'];
  medicine: (typeof import('./pharmacy-medicine'))['pharmacyMedicineRouter'];
  packLabel: (typeof import('./pharmacy-pack-label'))['pharmacyPackLabelRouter'];
  compliance: (typeof import('./pharmacy-supplier-compliance'))['pharmacySupplierComplianceRouter'];
};

function context(db: ScopedDb, userId: string) {
  return {
    db,
    entitlements: {
      organizationId: ORG,
      enabledModules: ['pharmacy-core', 'pharmacy-inventory', 'pharmacy-procurement'],
      modules: [],
      limits: {},
      seatLimit: 20,
      activeSeats: 8,
    },
    session: {
      expires: 'later',
      user: {
        id: userId,
        role: roleOf(userId),
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: ORG,
      },
    },
    organization: { id: ORG, vertical: 'PHARMACY', timezone: 'Asia/Karachi' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never;
}

function as<T>(
  userId: string,
  run: (api: {
    onboarding: ReturnType<(typeof routers)['onboarding']['createCaller']>;
    medicine: ReturnType<(typeof routers)['medicine']['createCaller']>;
    packLabel: ReturnType<(typeof routers)['packLabel']['createCaller']>;
    compliance: ReturnType<(typeof routers)['compliance']['createCaller']>;
  }) => Promise<T>
): Promise<T> {
  return withTenantDb(
    ORG,
    (db) => {
      const ctx = context(db, userId);
      return run({
        onboarding: routers.onboarding.createCaller(ctx),
        medicine: routers.medicine.createCaller(ctx),
        packLabel: routers.packLabel.createCaller(ctx),
        compliance: routers.compliance.createCaller(ctx),
      });
    },
    { userId, timeout: 60_000 }
  );
}

const profile = (branchId: string) => ({
  branchId,
  effectiveFrom: '2026-09-02',
  provinceCode: 'PK-PB',
  premisesAddressLine: '1 Synthetic Road',
  premisesCity: 'Lahore',
  premisesStorageDescription: 'Shelving and a fridge.',
  licenceCategory: 'RETAIL',
  licenceNumber: 'LIC-X10',
  licenceValidFrom: '2026-01-01',
  licenceValidTo: '2099-01-01',
  licenceEvidenceFileRef: '/api/files/licence.pdf',
  permittedSchedules: ['G'],
  qualifiedPersonRegistration: 'PC-X10',
  qualifiedPersonValidFrom: '2026-01-01',
  qualifiedPersonValidTo: '2099-01-01',
  qualifiedPersonCoverageRosterRef: '/api/files/roster.pdf',
  fiscalStatus: 'REGISTERED',
  retentionPrescriptionYears: 5,
  retentionInvoiceYears: 6,
  retentionControlledRegisterYears: 10,
});

const fixture = { packLevelId: '', poA: '', poB: '', lineB: '', receiptA: '', receiptB: '' };

describeIfDatabase('X10 branch admission, against PostgreSQL with RLS', () => {
  beforeAll(async () => {
    const scoped = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scoped.withTenantDb;
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    const { seedDepartments } = await import('@/lib/test-support/departments');
    routers = {
      onboarding: (await import('./pharmacy-onboarding')).pharmacyOnboardingRouter,
      medicine: (await import('./pharmacy-medicine')).pharmacyMedicineRouter,
      packLabel: (await import('./pharmacy-pack-label')).pharmacyPackLabelRouter,
      compliance: (await import('./pharmacy-supplier-compliance')).pharmacySupplierComplianceRouter,
    };
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb((db) =>
      db.$executeRawUnsafe(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
         VALUES ($1, $1, $1, $1, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
        ORG
      )
    );
    const address = { addressLine: '1 Synthetic Road', city: 'Lahore', provinceCode: 'PK-PB' };
    await withTenantDb(ORG, async (db) => {
      await seedDepartments(db, [ORG], ['LEADERSHIP']);
      await db.pharmacyBranch.createMany({
        data: [
          { id: A, code: 'A', name: 'Branch A', ...address },
          { id: B, code: 'B', name: 'Branch B', ...address },
        ],
      });
      const roleId = `x10_role_${suffix}`;
      await db.organizationRole.create({
        data: {
          id: roleId,
          key: `buyer-${suffix}`,
          name: 'buyer',
          permissions: {
            create: [
              'pharmacy:procurement',
              'pharmacy:orders',
              'pharmacy:catalogue-edit',
              'pharmacy:inventory',
            ].map((capability) => ({ capability, effect: 'ALLOW' as const })),
          },
        },
      });
      for (const id of [BUYER, OWNER]) {
        await db.user.create({
          data: {
            id,
            name: id,
            email: `${id}@example.test`,
            department: 'LEADERSHIP',
            title: id,
            role: roleOf(id),
            ...(id === BUYER ? { organizationRoleId: roleId } : {}),
          },
        });
      }
      await db.userPermissionOverride.create({
        data: {
          userId: BUYER,
          capability: 'admin:access',
          effect: 'ALLOW',
          reason: 'X10 fixture',
        },
      });
      // The owner by the one owner rule: role ADMIN with all-capability access (`*`).
      await db.userPermissionOverride.create({
        data: { userId: OWNER, capability: '*', effect: 'ALLOW', reason: 'X10 owner fixture' },
      });
      await db.pharmacyBranchAssignment.create({ data: { userId: BUYER, branchId: A } });

      await db.pharmacySupplier.create({
        data: {
          id: SUPPLIER,
          name: 'Synthetic Distributor',
          authorized: true,
          licences: {
            create: {
              licenceType: 'DRUG_SALE',
              licenceNumber: `DSL-${suffix}`,
              issuingAuthority: 'DRAP',
              issuedAt: new Date('2025-01-01T00:00:00.000Z'),
              expiresAt: new Date('2099-01-01T00:00:00.000Z'),
              verifiedAt: new Date('2025-01-02T00:00:00.000Z'),
            },
          },
        },
      });
      const mk = (id: string, branchId: string) =>
        db.pharmacyPurchaseOrder.create({
          data: { id, branchId, reference: id, supplierId: SUPPLIER, createdByUserId: OWNER },
        });
      fixture.poA = `x10_po_a_${suffix}`;
      fixture.poB = `x10_po_b_${suffix}`;
      await mk(fixture.poA, A);
      await mk(fixture.poB, B);
      const receipt = (id: string, branchId: string, purchaseOrderId: string) =>
        db.pharmacyGoodsReceipt.create({
          data: {
            id,
            branchId,
            purchaseOrderId,
            reference: id,
            supplierId: SUPPLIER,
            supplierInvoiceRef: id,
            supplierInvoiceDate: new Date('2026-01-01T00:00:00.000Z'),
            warrantyEvidenceRef: 'evidence',
            receivedByUserId: OWNER,
            receivedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        });
      fixture.receiptA = `x10_gr_a_${suffix}`;
      fixture.receiptB = `x10_gr_b_${suffix}`;
      await receipt(fixture.receiptA, A, fixture.poA);
      await receipt(fixture.receiptB, B, fixture.poB);
      for (const [po, gr, branchId] of [
        [fixture.poA, fixture.receiptA, A],
        [fixture.poB, fixture.receiptB, B],
      ] as const) {
        await db.$executeRawUnsafe(
          `INSERT INTO pharmacy_supplier_compliance_skips
           ("organizationId", operation, "supplierId", "purchaseOrderId", "goodsReceiptId", reference,
            "policyVersion", "supplierAuthorized", "licenceStatus", "actorUserId")
           VALUES ($1, 'PURCHASE_ORDER_CREATE', $2, $3, $4, $5, 1, false, 'NONE', $6)`,
          ORG,
          SUPPLIER,
          po,
          gr,
          `skip-${branchId}`,
          OWNER
        );
      }

      const medicine = await db.medicine.create({
        data: {
          organizationId: ORG,
          productName: `Synthetic tablet ${suffix}`,
          productFamily: 'PHARMACEUTICAL',
          presentations: { create: { organizationId: ORG, presentation: 'Tablet, 10 per strip' } },
        },
        include: { presentations: true },
      });
      const pack = await db.packLevel.create({
        data: {
          organizationId: ORG,
          presentationId: medicine.presentations[0]!.id,
          versionGroupId: `strip-${suffix}`,
          version: 1,
          level: 'STRIP',
          unitsPerParent: 10,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      fixture.packLevelId = pack.id;
      await db.pharmacyPackPrice.createMany({
        data: [A, B].map((branchId) => ({
          organizationId: ORG,
          packLevelId: pack.id,
          presentationId: medicine.presentations[0]!.id,
          branchId,
          isOverride: true,
          source: 'manual',
          createdById: OWNER,
          mrpMinor: 10_000,
          sellingPriceMinor: 9_000,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        })),
      });
    });
  }, 120_000);

  describe('regulatory and onboarding procedures', () => {
    it('lists only the admitted branches on the regulatory page, and every branch for the owner', async () => {
      const buyer = await as(BUYER, (api) => api.onboarding.regulatory());
      expect(buyer.branches.map((branch) => branch.id)).toEqual([A]);
      const refused = await as(BUYER, (api) => api.onboarding.regulatory({ branchId: B }));
      expect(refused.selectedBranchId).toBeNull();
      expect(refused.versions).toEqual([]);
      const owner = await as(OWNER, (api) => api.onboarding.regulatory());
      expect(owner.branches.map((branch) => branch.id).sort()).toEqual([A, B].sort());
    });

    it('refuses pharmacist coverage read and write at a branch the person is not assigned to', async () => {
      await expect(
        as(BUYER, (api) => api.onboarding.pharmacistCoverage({ branchId: B }))
      ).rejects.toMatchObject(BRANCH_REFUSAL);
      await expect(
        as(BUYER, (api) =>
          api.onboarding.savePharmacistCoverage({ branchId: B, revision: 0, windows: [] })
        )
      ).rejects.toMatchObject(BRANCH_REFUSAL);
      await expect(
        as(BUYER, (api) => api.onboarding.pharmacistCoverage({ branchId: A }))
      ).resolves.toMatchObject({ branchId: A });
      await expect(
        as(OWNER, (api) => api.onboarding.pharmacistCoverage({ branchId: B }))
      ).resolves.toMatchObject({ branchId: B });
    });

    it('refuses a province change at an unassigned branch and leaves it unchanged', async () => {
      await expect(
        as(BUYER, (api) => api.onboarding.setBranchProvince({ branchId: B, provinceCode: 'PK-SD' }))
      ).rejects.toMatchObject(BRANCH_REFUSAL);
      const row = await withTenantDb(ORG, (db) =>
        db.pharmacyBranch.findFirstOrThrow({ where: { id: B }, select: { provinceCode: true } })
      );
      expect(row.provinceCode).toBe('PK-PB');
    });

    it('refuses a regulatory profile at an unassigned branch and writes no row', async () => {
      await expect(
        as(BUYER, (api) => api.onboarding.saveRegulatoryProfile(profile(B) as never))
      ).rejects.toMatchObject(BRANCH_REFUSAL);
      const rows = await withTenantDb(ORG, (db) =>
        db.branchRegulatoryProfile.count({ where: { organizationId: ORG, branchId: B } })
      );
      expect(rows).toBe(0);
    });

    it('reads licence renewals only for admitted branches', async () => {
      const { readLicenceRenewalReminders } =
        await import('@/lib/pharmacy/licence-renewal-operations');
      const none = await withTenantDb(ORG, (db) =>
        readLicenceRenewalReminders(db, { organizationId: ORG, branchIds: [] })
      );
      expect(none.filter((reminder) => reminder.kind === 'BRANCH_LICENCE')).toEqual([]);
      await expect(as(BUYER, (api) => api.onboarding.licenceRenewals())).resolves.toBeDefined();
    });
  });

  describe('price procedures', () => {
    it('refuses setPackPrice and priceOverrides for a branch the person is not assigned to', async () => {
      await expect(
        as(BUYER, (api) =>
          api.medicine.setPackPrice({
            packLevelId: fixture.packLevelId,
            branchId: B,
            mrpMinor: 10_000,
            sellingPriceMinor: 9_000,
            effectiveFrom: new Date('2026-06-01T00:00:00.000Z'),
          })
        )
      ).rejects.toMatchObject(BRANCH_REFUSAL);
      await expect(
        as(BUYER, (api) => api.medicine.priceOverrides({ branchId: B }))
      ).rejects.toMatchObject(BRANCH_REFUSAL);
    });

    it('returns only admitted branches when no branch is named; the owner sees both', async () => {
      const buyer = await as(BUYER, (api) => api.medicine.priceOverrides({}));
      expect(buyer.map((row) => row.branchId)).toEqual([A]);
      const own = await as(BUYER, (api) => api.medicine.priceOverrides({ branchId: A }));
      expect(own.map((row) => row.branchId)).toEqual([A]);
      const owner = await as(OWNER, (api) => api.medicine.priceOverrides({}));
      expect(owner.map((row) => row.branchId).sort()).toEqual([A, B].sort());
    });
  });

  describe('pack-label read', () => {
    it('refuses a branch the person is not assigned to before reading the order line', async () => {
      await expect(
        as(BUYER, (api) =>
          api.packLabel.read({
            branchId: B,
            purchaseOrderId: fixture.poB,
            purchaseOrderLineId: 'does-not-matter',
            photo: { contentType: 'image/png', dataBase64: 'AAAA' },
          })
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/branch/i) });
    });
  });

  describe('supplier compliance skips', () => {
    it('returns [] for an order or receipt in a branch the buyer is not assigned to', async () => {
      expect(
        await as(BUYER, (api) => api.compliance.skips({ purchaseOrderId: fixture.poB }))
      ).toEqual([]);
      expect(
        await as(BUYER, (api) => api.compliance.skips({ goodsReceiptId: fixture.receiptB }))
      ).toEqual([]);
    });

    it('still returns the evidence for the buyer’s own branch and for the owner everywhere', async () => {
      const own = await as(BUYER, (api) => api.compliance.skips({ purchaseOrderId: fixture.poA }));
      expect(own).toHaveLength(1);
      const ownReceipt = await as(BUYER, (api) =>
        api.compliance.skips({ goodsReceiptId: fixture.receiptA })
      );
      expect(ownReceipt.length).toBeGreaterThan(0);
      const owner = await as(OWNER, (api) =>
        api.compliance.skips({ purchaseOrderId: fixture.poB })
      );
      expect(owner).toHaveLength(1);
    });
  });
});
