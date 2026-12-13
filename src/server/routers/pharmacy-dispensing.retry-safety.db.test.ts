/**
 * X7 — a retried pharmacist review decision is idempotent (the same person repeating the same
 * decision on the same review gets the existing decision back, nothing is appended), and queueing
 * a review for a sale line that does not resolve in the caller's organisation is NOT_FOUND.
 * Real routers and persisted roles, PostgreSQL as a NOSUPERUSER NOBYPASSRLS role.
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workspaceToday } from '@/lib/timezone';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import {
  pharmacyRegulatoryFixture,
  retirePharmacyRegulatoryRules,
} from '@/lib/test-support/pharmacy-regulatory';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const describeIfDatabase = databaseUrl ? describe : describe.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomBytes(6).toString('hex');
const ids = {
  org: `org_x7_${suffix}`,
  foreignOrg: `org_x7_foreign_${suffix}`,
  branch: `br_x7_${suffix}`,
  otherBranch: `br_x7_other_${suffix}`,
  foreignBranch: `br_x7_foreign_${suffix}`,
  /** Rings up the prescription sales; the requester of every review. */
  seller: `user_x7_seller_${suffix}`,
  /** A pharmacist assigned to this branch. */
  here: `user_x7_here_${suffix}`,
  /** A pharmacist assigned only to another branch of the same organisation. */
  elsewhere: `user_x7_elsewhere_${suffix}`,
  /** An organisation admin holding the dispensing right and the all-branches grant, assigned to no branch. */
  admin: `user_x7_admin_${suffix}`,
  /** A pharmacist assigned here, marked on leave. */
  onLeave: `user_x7_leave_${suffix}`,
  /** A pharmacist assigned here, made inactive. */
  inactive: `user_x7_inactive_${suffix}`,
  /** A custom role granting only the dispensing right, assigned here. */
  customAllow: `user_x7_custom_allow_${suffix}`,
  /** A custom role with the pharmacist's other grants and a dispensing DENY, assigned here. */
  customDeny: `user_x7_custom_deny_${suffix}`,
  /** The pharmacist role, assigned here, with a personal dispensing DENY override. */
  overrideDeny: `user_x7_override_deny_${suffix}`,
  /** The shipped Cashier role, assigned here: no dispensing right. */
  cashier: `user_x7_cashier_${suffix}`,
  /** A pharmacist assigned here whose staff profile (the PIN identity) is suspended. */
  suspendedProfile: `user_x7_suspended_${suffix}`,
  /** A pharmacist of another organisation. */
  foreign: `user_x7_foreign_${suffix}`,
};

type Status = 'ACTIVE' | 'ON_LEAVE' | 'INACTIVE';
type Person = {
  id: string;
  org: string;
  role: 'ADMIN' | 'EMPLOYEE';
  status: Status;
  grants: Array<[string, 'ALLOW' | 'DENY']>;
  branchId: string | null;
};
const template = (key: string): Array<[string, 'ALLOW' | 'DENY']> =>
  PHARMACY_ROLE_TEMPLATES.find((role) => role.key === key)!.capabilities.map((capability) => [
    capability,
    'ALLOW',
  ]);
const person = (id: string, over: Partial<Person> = {}): Person => ({
  id,
  org: ids.org,
  role: 'EMPLOYEE',
  status: 'ACTIVE',
  grants: template('pharmacist'),
  branchId: ids.branch,
  ...over,
});
const PEOPLE: Person[] = [
  person(ids.seller, { grants: template('pharmacist-cashier') }),
  person(ids.here),
  person(ids.elsewhere, { branchId: ids.otherBranch }),
  person(ids.admin, { role: 'ADMIN', grants: [['pharmacy:dispense', 'ALLOW']], branchId: null }),
  person(ids.onLeave, { status: 'ON_LEAVE' }),
  person(ids.inactive, { status: 'INACTIVE' }),
  person(ids.customAllow, { grants: [['pharmacy:dispense', 'ALLOW']] }),
  person(ids.customDeny, {
    grants: [
      ...template('pharmacist').filter(([capability]) => capability !== 'pharmacy:dispense'),
      ['pharmacy:dispense', 'DENY'],
    ],
  }),
  person(ids.overrideDeny),
  person(ids.cashier, { grants: template('cashier') }),
  person(ids.suspendedProfile),
  person(ids.foreign, { org: ids.foreignOrg, branchId: ids.foreignBranch }),
];
const byId = (id: string) => PEOPLE.find((entry) => entry.id === id)!;

const rulesId = pharmacyRegulatoryFixture(ids.branch).rules.id;
const businessDate = new Date(`${workspaceToday('UTC')}T00:00:00.000Z`);
const key = () => randomBytes(8).toString('hex');
const BRANCH_REFUSAL = {
  code: 'FORBIDDEN',
  message:
    'You are not assigned to this branch. Only a pharmacist assigned to this branch can sign or decide its prescription checks.',
};

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
type SalesCaller = {
  create: (input: { branchId: string; deviceId: string }) => Promise<{ id: string }>;
  addLine: (input: Record<string, unknown>) => Promise<{ line: { id: string } }>;
  openDrawer: (input: Record<string, unknown>) => Promise<unknown>;
};
type Decision = { reviewItemId: string; kind: string; reason?: string };
type DispensingCaller = {
  decideReview: (input: Decision) => Promise<{ id: string }>;
  selfSignReview: (input: { reviewItemId: string; pin: string }) => Promise<unknown>;
};

type DispensingWrites = {
  enqueueReview: (input: { prescriptionLineId: string; saleLineId: string }) => Promise<unknown>;
  recordSubstitution: (input: Record<string, string | boolean>) => Promise<unknown>;
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let pharmacySalesRouter: typeof import('./pharmacy-sales').pharmacySalesRouter;
let pharmacyDispensingRouter: typeof import('./pharmacy-dispensing').pharmacyDispensingRouter;
let disconnect: (() => Promise<void>) | null = null;
let patientId: string;
let prescriptionLineId: string;
let rx: { medicineId: string; presentationId: string; packLevelId: string };

/** The session the app would hold for this person (role and status as stored). */
function context(entry: Person) {
  return {
    entitlements: {
      organizationId: entry.org,
      enabledModules: ['pharmacy-counter', 'pharmacy-dispensing'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: entry.id,
        role: entry.role,
        department: 'LEADERSHIP',
        status: entry.status,
        organizationId: entry.org,
      },
    },
    organization: { id: entry.org, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
}

function dispensing<T>(userId: string, run: (api: DispensingCaller) => Promise<T>) {
  const entry = byId(userId);
  return withTenantDb(
    entry.org,
    (db) =>
      run(
        pharmacyDispensingRouter.createCaller({
          db,
          ...context(entry),
        } as never) as unknown as DispensingCaller
      ),
    { timeout: 60_000, userId }
  );
}

const decide = (userId: string, decision: Decision) =>
  dispensing(userId, (api) => api.decideReview(decision));

const tenant = <T>(run: (db: ScopedDb) => Promise<T>) =>
  withTenantDb(ids.org, run, { userId: ids.seller });

/** A sale the seller rang up holding one prescription line; addLine queued its review. */
function ringUp() {
  return withTenantDb(
    ids.org,
    async (db) => {
      const api = pharmacySalesRouter.createCaller({
        db,
        ...context(byId(ids.seller)),
      } as never) as unknown as SalesCaller;
      const sale = await api.create({ branchId: ids.branch, deviceId: `device-${ids.seller}` });
      const added = await api.addLine({
        branchId: ids.branch,
        saleId: sale.id,
        ...rx,
        saleUnit: 'STRIP',
        quantity: 1,
        canonicalUnitsPerSaleUnit: 10,
        prescription: { prescriptionLineId, patientId },
        idempotencyKey: key(),
      });
      const review = await db.pharmacyPharmacistReviewItem.findFirstOrThrow({
        where: { saleLineId: added.line.id },
      });
      return { saleId: sale.id, saleLineId: added.line.id, reviewItemId: review.id };
    },
    { timeout: 60_000, userId: ids.seller }
  );
}

const decisions = (reviewItemId: string) =>
  tenant((db) =>
    db.pharmacyPharmacistReviewDecision.findMany({
      where: { reviewItemId },
      orderBy: { createdAt: 'asc' },
      select: { actorUserId: true, kind: true, signedAt: true },
    })
  );

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const salesModule = await import('./pharmacy-sales');
  const dispensingModule = await import('./pharmacy-dispensing');
  const ledger = await import('@/lib/pharmacy/stock-ledger');
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { db } = await import('@/lib/db');
  withTenantDb = scoped.withTenantDb;
  withPlatformDb = scoped.withPlatformDb;
  pharmacySalesRouter = salesModule.pharmacySalesRouter;
  pharmacyDispensingRouter = dispensingModule.pharmacyDispensingRouter;
  disconnect = () => db.$disconnect();
  const [role] = await withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    )
  );
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  const { rules, profile } = pharmacyRegulatoryFixture(ids.branch);
  await withPlatformDb((tx) => tx.jurisdictionRuleSet.create({ data: rules }));
  for (const org of [ids.org, ids.foreignOrg])
    await withPlatformDb((tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
         VALUES ($1, $1, 'Branch Rx', 'Branch Rx', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
        org
      )
    );
  const branches: Array<[string, string, string]> = [
    [ids.org, ids.branch, 'HERE'],
    [ids.org, ids.otherBranch, 'OTHER'],
    [ids.foreignOrg, ids.foreignBranch, 'FOREIGN'],
  ];
  for (const org of [ids.org, ids.foreignOrg])
    await withTenantDb(org, async (tx) => {
      await seedDepartments(tx, [org], ['LEADERSHIP']);
      for (const [branchOrg, id, code] of branches)
        if (branchOrg === org)
          await tx.pharmacyBranch.create({
            data: {
              id,
              code,
              name: code,
              addressLine: '1 Road',
              city: 'Lahore',
              provinceCode: 'PB',
            },
          });
      for (const entry of PEOPLE.filter((candidate) => candidate.org === org)) {
        await tx.organizationRole.create({
          data: {
            id: `role_${entry.id}`,
            key: `role_${entry.id}`,
            name: entry.id,
            permissions: {
              create: entry.grants.map(([capability, effect]) => ({ capability, effect })),
            },
          },
        });
        await tx.user.create({
          data: {
            id: entry.id,
            name: entry.id,
            email: `${entry.id}@example.test`,
            department: 'LEADERSHIP',
            title: 'Counter',
            role: entry.role,
            status: entry.status,
            organizationRoleId: `role_${entry.id}`,
          },
        });
        if (entry.branchId)
          await tx.pharmacyBranchAssignment.create({
            data: { userId: entry.id, branchId: entry.branchId, active: true },
          });
      }
    });
  await tenant(async (tx) => {
    await tx.branchRegulatoryProfile.create({
      data: { ...profile, premises: { addressLine: '1 Road', city: 'Lahore' } },
    });
    // OW3: this ADMIN fixture is a cross-branch actor by the personal grant, not by role ADMIN.
    await tx.userPermissionOverride.create({
      data: {
        userId: ids.admin,
        capability: 'pharmacy:all-branches',
        effect: 'ALLOW',
        reason: 'OW3 personal all-branches grant',
      },
    });
    await tx.userPermissionOverride.create({
      data: {
        userId: ids.overrideDeny,
        capability: 'pharmacy:dispense',
        effect: 'DENY',
        reason: 'DEV-955 test: dispensing withdrawn',
      },
    });
    await tx.restaurantStaffProfile.create({
      data: { userId: ids.suspendedProfile, displayName: 'Suspended', status: 'SUSPENDED' },
    });
    const location = await tx.pharmacyStockLocation.create({
      data: { branchId: ids.branch, code: `MAIN-${suffix}`, name: 'Main', kind: 'STORE' },
    });
    const medicine = await tx.medicine.create({
      data: {
        productName: `Amoxicillin ${suffix}`,
        productFamily: 'PHARMACEUTICAL',
        rx: true,
        saleable: true,
        presentations: { create: { presentation: 'Capsule, 10 per strip' } },
      },
      include: { presentations: true },
    });
    const packLevel = await tx.packLevel.create({
      data: {
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `strip-${suffix}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const batch = await tx.pharmacyManufacturingBatch.create({
      data: {
        medicineId: medicine.id,
        batchNumber: `B-${suffix}`,
        expiresAt: new Date('2028-10-01T00:00:00.000Z'),
        expiryPrecision: 'DAY',
      },
    });
    await ledger.receiveLot(
      tx,
      { organizationId: ids.org, branchId: ids.branch, actorId: ids.seller },
      {
        manufacturingBatchId: batch.id,
        packLevelId: packLevel.id,
        stockLocationId: location.id,
        unitsPerPack: 10,
        supplierName: 'Distributor Ltd',
        supplierInvoiceRef: `INV-${suffix}`,
        unitCostMinor: 100,
        printedMrpMinor: 2000,
        receivedExpiresAt: new Date('2028-10-01T00:00:00.000Z'),
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 500,
        idempotencyKey: `receipt-${suffix}`,
        receivedAt: new Date('2026-02-01T00:00:00.000Z'),
      }
    );
    rx = {
      medicineId: medicine.id,
      presentationId: medicine.presentations[0]!.id,
      packLevelId: packLevel.id,
    };
    const patient = await tx.pharmacyPatient.create({ data: { displayName: 'Synthetic patient' } });
    patientId = patient.id;
    const prescriber = await tx.pharmacyPrescriber.create({
      data: { name: 'Dr Synthetic', registrationNumber: `PMDC-${suffix}` },
    });
    const prescription = await tx.prescription.create({
      data: {
        patientId,
        prescriberId: prescriber.id,
        sourceKind: 'PAPER_IMAGE',
        sourceFileRef: `paper:${suffix}`,
        validFrom: new Date(Date.now() - 30 * 86_400_000),
        validUntil: new Date(Date.now() + 365 * 86_400_000),
        authorizedRepeats: 100,
        capturedByUserId: ids.seller,
        lines: {
          create: {
            lineNumber: 1,
            medicineId: rx.medicineId,
            presentationId: rx.presentationId,
            authorizedCanonicalUnits: 100_000,
            directions: 'One capsule three times a day',
          },
        },
      },
      include: { lines: true },
    });
    prescriptionLineId = prescription.lines[0]!.id;
  });
  await withTenantDb(
    ids.org,
    (db) =>
      (
        pharmacySalesRouter.createCaller({
          db,
          ...context(byId(ids.seller)),
        } as never) as unknown as SalesCaller
      ).openDrawer({
        branchId: ids.branch,
        deviceId: `device-${ids.seller}`,
        businessDate,
        openingFloatMinor: 0,
      }),
    { timeout: 60_000, userId: ids.seller }
  );
}, 120_000);

afterAll(async () => {
  if (databaseUrl) await retirePharmacyRegulatoryRules(withPlatformDb, [rulesId]);
  await disconnect?.();
});

describeIfDatabase('review decisions and queueing are safe on retry (X7)', () => {
  it('returns the existing decision when the same actor repeats the same decision', async () => {
    const sale = await ringUp();
    const decision = { reviewItemId: sale.reviewItemId, kind: 'VERIFY' };
    const first = await decide(ids.here, decision);
    const retry = await decide(ids.here, decision);
    expect(retry.id).toBe(first.id);
    expect(await decisions(sale.reviewItemId)).toHaveLength(1);
  });

  it('treats a repeat with a different reason or kind, or by another actor, as a new decision', async () => {
    const sale = await ringUp();
    const first = await decide(ids.here, {
      reviewItemId: sale.reviewItemId,
      kind: 'CLARIFY',
      reason: 'Dose unclear.',
    });
    const other = await decide(ids.here, {
      reviewItemId: sale.reviewItemId,
      kind: 'CLARIFY',
      reason: 'Dose still unclear.',
    });
    const kind = await decide(ids.here, { reviewItemId: sale.reviewItemId, kind: 'VERIFY' });
    const actor = await decide(ids.admin, {
      reviewItemId: sale.reviewItemId,
      kind: 'CLARIFY',
      reason: 'Dose unclear.',
    });
    expect(new Set([first.id, other.id, kind.id, actor.id]).size).toBe(4);
    expect(await decisions(sale.reviewItemId)).toHaveLength(4);
  });

  it('still refuses a retry from someone who may not decide at the branch', async () => {
    const sale = await ringUp();
    await decide(ids.here, { reviewItemId: sale.reviewItemId, kind: 'VERIFY' });
    await expect(
      decide(ids.elsewhere, { reviewItemId: sale.reviewItemId, kind: 'VERIFY' })
    ).rejects.toMatchObject(BRANCH_REFUSAL);
    expect(await decisions(sale.reviewItemId)).toHaveLength(1);
  });

  it('refuses to queue a review for a sale line that does not exist', async () => {
    const before = await tenant((db) => db.pharmacyPharmacistReviewItem.count());
    const enqueue = (saleLineId: string) =>
      dispensing(ids.here, (api) =>
        (api as unknown as DispensingWrites).enqueueReview({ prescriptionLineId, saleLineId })
      );
    await expect(enqueue(`missing_${suffix}`)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await tenant((db) => db.pharmacyPharmacistReviewItem.count())).toBe(before);
  });
  it('records exactly one decision when the same decision arrives from two concurrent requests', async () => {
    const sale = await ringUp();
    const decision = { reviewItemId: sale.reviewItemId, kind: 'VERIFY' };
    // Hold each request after its lookup until both have looked (or 1.5 s pass), so without a
    // lock both would find nothing and both would insert. With the lock the second request
    // waits for the first to commit, so it never meets the barrier and finds the first's row.
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const barrier = async () => {
      if (++arrived === 2) release();
      await Promise.race([both, new Promise((resolve) => setTimeout(resolve, 1500))]);
    };
    const racing = () =>
      withTenantDb(
        ids.org,
        (db) => {
          const delegate = db.pharmacyPharmacistReviewDecision;
          const held = new Proxy(db, {
            get(target, prop) {
              if (prop === 'pharmacyPharmacistReviewDecision')
                return new Proxy(delegate, {
                  get(inner, method) {
                    const value = Reflect.get(inner, method) as unknown;
                    if (method !== 'findFirst') return value;
                    return async (...args: unknown[]) => {
                      const found = await (value as (...a: unknown[]) => Promise<unknown>).apply(
                        inner,
                        args
                      );
                      await barrier();
                      return found;
                    };
                  },
                });
              const value = Reflect.get(target, prop) as unknown;
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return (
            pharmacyDispensingRouter.createCaller({
              db: held,
              ...context(byId(ids.here)),
            } as never) as unknown as DispensingCaller
          ).decideReview(decision);
        },
        { timeout: 60_000, userId: ids.here }
      );
    const [a, b] = await Promise.all([racing(), racing()]);
    expect(a.id).toBe(b.id);
    expect(await decisions(sale.reviewItemId)).toHaveLength(1);
  });

  describe("queueing a review for a sale line outside the caller's scope", () => {
    const enqueue = (saleLineId: string) =>
      dispensing(ids.here, (api) =>
        (api as unknown as DispensingWrites).enqueueReview({ prescriptionLineId, saleLineId })
      );
    const lineIn = (organizationId: string, branchId: string, userId: string) =>
      withTenantDb(
        organizationId,
        async (db) => {
          const sale = await db.pharmacySale.create({
            data: { branchId, createdByUserId: userId },
          });
          const line = await db.pharmacySaleLine.create({
            data: {
              branchId,
              saleId: sale.id,
              ...rx,
              saleUnit: 'STRIP',
              quantity: 1,
              canonicalUnitsPerSaleUnit: 10,
              canonicalUnits: 10,
              unitPriceMinor: 2000,
              grossMinor: 2000,
              proRataCeilingMinor: 2000,
              unitCostMinor: 100,
              idempotencyKey: key(),
            },
          });
          return line.id;
        },
        { timeout: 60_000, userId }
      );
    const reviewItemCount = () =>
      withPlatformDb((tx) =>
        tx.pharmacyPharmacistReviewItem.count({ where: { requestedByUserId: ids.here } })
      );

    it('refuses a sale line of another organisation with NOT_FOUND and creates nothing', async () => {
      const foreignLine = await lineIn(ids.foreignOrg, ids.foreignBranch, ids.foreign);
      const before = await reviewItemCount();
      await expect(enqueue(foreignLine)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await reviewItemCount()).toBe(before);
    });

    it('refuses a sale line of another branch (the branch rule) and creates nothing', async () => {
      const otherBranchLine = await lineIn(ids.org, ids.otherBranch, ids.seller);
      const before = await reviewItemCount();
      await expect(enqueue(otherBranchLine)).rejects.toMatchObject(BRANCH_REFUSAL);
      expect(await reviewItemCount()).toBe(before);
    });
  });
});
