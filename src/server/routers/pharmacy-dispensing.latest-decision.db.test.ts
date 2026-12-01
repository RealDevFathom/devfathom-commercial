/**
 * DEV-1071 — a prescription line is released for sale only when the LATEST gating decision on its
 * pharmacist review is a signature. A refusal after a signature holds the line again; a plain
 * signature cannot follow a refusal; only an independent pharmacist's reasoned override clears
 * it, and the database refuses anything else. The read-only report counts completed sales whose
 * line was refused when the sale completed.
 * Real routers, the migrated schema and persisted roles, PostgreSQL as a NOSUPERUSER NOBYPASSRLS
 * role. Skipped unless TEST_DATABASE_URL is set; the historical-row cases also need
 * PHARMACY_TEST_OWNER_DATABASE_URL (the migration owner) to write rows the trigger now refuses.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import pg from 'pg';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recordTrpcAudit } from '@/server/audit';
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
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const describeIfOwner = databaseUrl && ownerUrl ? describe : describe.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomBytes(6).toString('hex');
const ids = {
  org: `org_d1071_${suffix}`,
  branch: `br_d1071_${suffix}`,
  /** Rings up every prescription line: the requester of each review. */
  seller: `user_d1071_seller_${suffix}`,
  /** Pharmacists assigned to the branch. */
  p1: `user_d1071_p1_${suffix}`,
  p2: `user_d1071_p2_${suffix}`,
  p3: `user_d1071_p3_${suffix}`,
};
const rulesId = pharmacyRegulatoryFixture(ids.branch).rules.id;
const businessDate = new Date(`${workspaceToday('UTC')}T00:00:00.000Z`);
const deviceFor = (userId: string) => `device-${userId}`;
const key = () => randomBytes(8).toString('hex');
const SIGN_REQUIRED = { code: 'BAD_REQUEST', message: 'A signed pharmacist decision is required.' };
const OVERRIDE_REQUIRED = {
  code: 'FORBIDDEN',
  message: 'A refused review requires an override with a reason from a different pharmacist.',
};
const REASON = 'Dose and indication confirmed with the prescriber.';
const report = readFileSync('scripts/reports/pharmacy-refused-at-completion.sql', 'utf8');

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
type Cart = {
  status: string;
  totals: { netMinor: number };
  lines: Array<{ id: string; prescriptionSigned?: boolean }>;
};
type SalesCaller = {
  create: (input: { branchId: string; deviceId: string }) => Promise<{ id: string }>;
  addLine: (input: Record<string, unknown>) => Promise<{ line: { id: string } }>;
  counterCart: (input: { branchId: string; saleId: string }) => Promise<Cart>;
  openDrawer: (input: Record<string, unknown>) => Promise<unknown>;
  tender: (input: Record<string, unknown>) => Promise<{ settled: boolean }>;
};
type Decided = {
  id: string;
  kind: string;
  actorUserId: string;
  reason: string | null;
  overrideSignedAt: Date | null;
  createdAt: Date;
};
type DispensingCaller = {
  decideReview: (input: {
    reviewItemId: string;
    kind: string;
    reason?: string;
  }) => Promise<Decided>;
  selfSignReview: (input: { reviewItemId: string; pin: string }) => Promise<unknown>;
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let pharmacySalesRouter: typeof import('./pharmacy-sales').pharmacySalesRouter;
let pharmacyDispensingRouter: typeof import('./pharmacy-dispensing').pharmacyDispensingRouter;
let disconnect: (() => Promise<void>) | null = null;
let patientId: string;
let prescriptionLineId: string;
let rx: { medicineId: string; presentationId: string; packLevelId: string };

function context(userId: string) {
  return {
    entitlements: {
      organizationId: ids.org,
      enabledModules: ['pharmacy-counter', 'pharmacy-dispensing'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: userId,
        role: 'EMPLOYEE',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: ids.org,
      },
    },
    organization: { id: ids.org, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
}

function sales<T>(userId: string, run: (api: SalesCaller, db: ScopedDb) => Promise<T>) {
  return withTenantDb(
    ids.org,
    (db) =>
      run(
        pharmacySalesRouter.createCaller({
          db,
          ...context(userId),
        } as never) as unknown as SalesCaller,
        db
      ),
    { timeout: 60_000, userId }
  );
}

function dispensing<T>(userId: string, run: (api: DispensingCaller) => Promise<T>) {
  return withTenantDb(
    ids.org,
    (db) =>
      run(
        pharmacyDispensingRouter.createCaller({
          db,
          ...context(userId),
        } as never) as unknown as DispensingCaller
      ),
    { timeout: 60_000, userId }
  );
}

const decide = (userId: string, reviewItemId: string, kind: string, reason?: string) =>
  dispensing(userId, (api) => api.decideReview({ reviewItemId, kind, reason }));

const tenant = <T>(run: (db: ScopedDb) => Promise<T>) =>
  withTenantDb(ids.org, run, { userId: ids.seller });

type Bill = { saleId: string; saleLineId: string; reviewItemId: string; netMinor: number };

/** A bill the seller rang up holding one prescription line; addLine queued its review. */
function ringUp(): Promise<Bill> {
  return sales(ids.seller, async (api, db) => {
    const sale = await api.create({ branchId: ids.branch, deviceId: deviceFor(ids.seller) });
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
    const bill = await api.counterCart({ branchId: ids.branch, saleId: sale.id });
    return {
      saleId: sale.id,
      saleLineId: added.line.id,
      reviewItemId: review.id,
      netMinor: bill.totals.netMinor,
    };
  });
}

const payInCash = (bill: Bill) =>
  sales(ids.seller, (api) =>
    api.tender({
      branchId: ids.branch,
      saleId: bill.saleId,
      deviceId: deviceFor(ids.seller),
      businessDate,
      type: 'CASH',
      amountMinor: bill.netMinor,
      cashReceivedMinor: bill.netMinor,
      idempotencyKey: key(),
    })
  );

const signedAtCounter = (bill: Bill) =>
  sales(ids.seller, async (api) => {
    const cart = await api.counterCart({ branchId: ids.branch, saleId: bill.saleId });
    return cart.lines.find((line) => line.id === bill.saleLineId)?.prescriptionSigned;
  });

const decisions = (reviewItemId: string) =>
  tenant((db) =>
    db.pharmacyPharmacistReviewDecision.findMany({
      where: { reviewItemId },
      orderBy: { createdAt: 'asc' },
      select: { actorUserId: true, kind: true },
    })
  );

/** A raw decision insert as the restricted runtime role, outside every application check. */
const rawDecision = (reviewItemId: string, kind: string, actorUserId: string, reason?: string) =>
  tenant((db) =>
    db.$executeRawUnsafe(
      `INSERT INTO pharmacy_pharmacist_review_decisions
         (id, "organizationId", "reviewItemId", kind, "actorUserId", reason, "signedAt")
       VALUES ($1, $2, $3, $4::"PharmacyReviewDecisionKind", $5, $6,
               CASE WHEN $4::text = 'SIGN' THEN now() END)`,
      `raw_${key()}`,
      ids.org,
      reviewItemId,
      kind,
      actorUserId,
      reason ?? null
    )
  );

/**
 * Rows written before the latest-decision trigger existed (their timestamps could tie, and
 * nothing stopped a signature after a refusal). The migration owner lifts only that trigger for
 * this one transaction; every other guard on the table stays on.
 */
async function writeHistoricalDecisions(
  rows: Array<{ reviewItemId: string; kind: string; actorUserId: string; createdAt: Date }>
) {
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.current_organization_id', $1, true)`, [ids.org]);
    await owner.query(
      'ALTER TABLE pharmacy_pharmacist_review_decisions DISABLE TRIGGER pharmacy_rx_latest_gating_decision'
    );
    for (const row of rows)
      await owner.query(
        `INSERT INTO pharmacy_pharmacist_review_decisions
           (id, "organizationId", "reviewItemId", kind, "actorUserId", "signedAt", "createdAt")
         VALUES ($1, $2, $3, $4::"PharmacyReviewDecisionKind", $5,
                 CASE WHEN $4::text = 'SIGN' THEN $6::timestamp END, $6::timestamp)`,
        [`hist_${key()}`, ids.org, row.reviewItemId, row.kind, row.actorUserId, row.createdAt]
      );
    await owner.query(
      'ALTER TABLE pharmacy_pharmacist_review_decisions ENABLE TRIGGER pharmacy_rx_latest_gating_decision'
    );
    await owner.query('COMMIT');
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  } finally {
    await owner.end();
  }
}

/** The report's aggregate, run as the runtime role inside this organization. */
const runReport = () =>
  tenant(async (db) => {
    const select = report.slice(report.indexOf('SELECT'), report.lastIndexOf('COMMIT'));
    const rows = await db.$queryRawUnsafe<Array<Record<string, bigint | number>>>(
      select.trim().replace(/;$/, '')
    );
    return Object.fromEntries(
      Object.entries(rows[0]!).map(([name, value]) => [name, Number(value)])
    );
  });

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
  await withPlatformDb((tx) =>
    tx.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, 'Latest Rx', 'Latest Rx', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      ids.org
    )
  );
  const template = (name: string) =>
    PHARMACY_ROLE_TEMPLATES.find((role) => role.key === name)!.capabilities;
  await tenant(async (tx) => {
    await seedDepartments(tx, [ids.org], ['LEADERSHIP']);
    await tx.pharmacyBranch.create({
      data: {
        id: ids.branch,
        code: 'HERE',
        name: 'HERE',
        addressLine: '1 Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await tx.branchRegulatoryProfile.create({
      data: { ...profile, premises: { addressLine: '1 Road', city: 'Lahore' } },
    });
    const people: Array<[string, string]> = [
      [ids.seller, 'pharmacist-cashier'],
      [ids.p1, 'pharmacist'],
      [ids.p2, 'pharmacist'],
      [ids.p3, 'pharmacist'],
    ];
    for (const [id, roleKey] of people) {
      await tx.organizationRole.create({
        data: {
          id: `role_${id}`,
          key: `role_${id}`,
          name: id,
          permissions: {
            create: template(roleKey).map((capability) => ({ capability, effect: 'ALLOW' })),
          },
        },
      });
      await tx.user.create({
        data: {
          id,
          name: id,
          email: `${id}@example.test`,
          department: 'LEADERSHIP',
          title: 'Counter',
          organizationRoleId: `role_${id}`,
        },
      });
      await tx.pharmacyBranchAssignment.create({
        data: { userId: id, branchId: ids.branch, active: true },
      });
    }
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
        quantityUnits: 2000,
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
  await sales(ids.seller, (api) =>
    api.openDrawer({
      branchId: ids.branch,
      deviceId: deviceFor(ids.seller),
      businessDate,
      openingFloatMinor: 0,
    })
  );
}, 120_000);

afterAll(async () => {
  if (databaseUrl) await retirePharmacyRegulatoryRules(withPlatformDb, [rulesId]);
  await disconnect?.();
});

describeIfDatabase('the latest pharmacist decision releases a prescription line (DEV-1071)', () => {
  it('holds a signed line again after a refusal, through a later clinical note', async () => {
    const bill = await ringUp();
    await decide(ids.p1, bill.reviewItemId, 'SIGN');
    expect(await signedAtCounter(bill)).toBe(true);
    await decide(ids.p2, bill.reviewItemId, 'REFUSE', 'Interacts with the current medicines.');
    await decide(ids.p1, bill.reviewItemId, 'COUNSEL', 'Patient counselled.');
    expect(await signedAtCounter(bill)).toBe(false);
    await expect(payInCash(bill)).rejects.toMatchObject(SIGN_REQUIRED);
    expect(
      await tenant((db) => db.pharmacySale.findFirstOrThrow({ where: { id: bill.saleId } }))
    ).toMatchObject({ status: 'OPEN', completedAt: null });
  });

  it('refuses a plain signature and a self-signature after a refusal, in the app and the database', async () => {
    const bill = await ringUp();
    await decide(ids.p2, bill.reviewItemId, 'REFUSE', 'Not for this patient.');
    await expect(
      dispensing(ids.seller, (api) =>
        api.selfSignReview({ reviewItemId: bill.reviewItemId, pin: '4826' })
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'A refused prescription review cannot be self-signed.',
    });
    await expect(decide(ids.p1, bill.reviewItemId, 'SIGN')).rejects.toMatchObject(
      OVERRIDE_REQUIRED
    );
    await expect(rawDecision(bill.reviewItemId, 'SIGN', ids.p1)).rejects.toThrow(
      /independent override/
    );
    expect(await decisions(bill.reviewItemId)).toEqual([{ actorUserId: ids.p2, kind: 'REFUSE' }]);
    await expect(payInCash(bill)).rejects.toMatchObject(SIGN_REQUIRED);
  });

  it('releases only a reasoned override by a pharmacist other than the refuser and the seller, audited', async () => {
    const bill = await ringUp();
    const refusal = await decide(ids.p2, bill.reviewItemId, 'REFUSE', 'Dose too high.');
    for (const userId of [ids.p2, ids.seller])
      await expect(decide(userId, bill.reviewItemId, 'OVERRIDE', REASON)).rejects.toMatchObject(
        OVERRIDE_REQUIRED
      );
    await expect(decide(ids.p1, bill.reviewItemId, 'OVERRIDE')).rejects.toMatchObject(
      OVERRIDE_REQUIRED
    );
    // The database holds the same rule for a write that skips the application.
    for (const [actor, reason] of [
      [ids.p2, REASON],
      [ids.seller, REASON],
      [ids.p1, '   '],
    ] as const)
      await expect(rawDecision(bill.reviewItemId, 'OVERRIDE', actor, reason)).rejects.toThrow(
        /different pharmacist and a reason/
      );
    vi.mocked(recordTrpcAudit).mockClear();
    const override = await decide(ids.p1, bill.reviewItemId, 'OVERRIDE', REASON);
    expect(override).toMatchObject({
      kind: 'OVERRIDE',
      reason: REASON,
      actorUserId: ids.p1,
      overrideSignedAt: expect.any(Date),
    });
    const [entry] = vi
      .mocked(recordTrpcAudit)
      .mock.calls.map(([args]) => args)
      .filter((args) => /decideReview$/.test(args.path));
    expect(entry).toMatchObject({
      outcome: 'SUCCESS',
      input: { kind: 'OVERRIDE', reason: REASON },
      ctx: {
        audit: {
          detail: {
            metadata: {
              branchId: ids.branch,
              reviewItemId: bill.reviewItemId,
              overturnedRefusalId: refusal.id,
            },
          },
        },
      },
    });
    expect(await signedAtCounter(bill)).toBe(true);
    await expect(payInCash(bill)).resolves.toMatchObject({ settled: true });
  });

  it('stamps an override signature only on an override of a refusal', async () => {
    const bill = await ringUp();
    const note = await decide(ids.p1, bill.reviewItemId, 'OVERRIDE', 'Clinical note only.');
    expect(note.overrideSignedAt).toBeNull();
    await expect(payInCash(bill)).rejects.toMatchObject(SIGN_REQUIRED);
    await expect(
      tenant((db) =>
        db.$executeRawUnsafe(
          `INSERT INTO pharmacy_pharmacist_review_decisions
             (id, "organizationId", "reviewItemId", kind, "actorUserId", reason, "overrideSignedAt")
           VALUES ($1, $2, $3, 'OVERRIDE', $4, 'Forged release', now())`,
          `raw_${key()}`,
          ids.org,
          bill.reviewItemId,
          ids.p1
        )
      )
    ).rejects.toThrow(/override signature/);
  });
});

describeIfOwner('historical decisions and the read-only report (DEV-1071)', () => {
  it('holds a historical review whose signature and refusal share a timestamp', async () => {
    const bill = await ringUp();
    const at = new Date('2026-01-02T00:00:00.000Z');
    await writeHistoricalDecisions([
      { reviewItemId: bill.reviewItemId, kind: 'SIGN', actorUserId: ids.p1, createdAt: at },
      { reviewItemId: bill.reviewItemId, kind: 'REFUSE', actorUserId: ids.p2, createdAt: at },
    ]);
    expect(
      await tenant(
        (db) =>
          db.$queryRaw<Array<{ kind: string }>>`
          SELECT kind::text FROM pharmacy_rx_latest_gate(${ids.org}, ${bill.reviewItemId})`
      )
    ).toEqual([{ kind: 'REFUSE' }]);
    expect(await signedAtCounter(bill)).toBe(false);
    await expect(payInCash(bill)).rejects.toMatchObject(SIGN_REQUIRED);
  });

  it('counts only sales completed while their line was refused', async () => {
    const before = await runReport();
    // Signed and paid: the signature is the decision in force at completion.
    const paid = await ringUp();
    await decide(ids.p1, paid.reviewItemId, 'SIGN');
    await payInCash(paid);
    const { completedAt } = await tenant((db) =>
      db.pharmacySale.findFirstOrThrow({
        where: { id: paid.saleId },
        select: { completedAt: true },
      })
    );
    // A refusal recorded after completion does not change what was in force then.
    await decide(ids.p2, paid.reviewItemId, 'REFUSE', 'Reviewed after the sale.');
    expect(await runReport()).toEqual(before);
    // A refusal in force when the sale completed (written as history) is counted once.
    await writeHistoricalDecisions([
      {
        reviewItemId: paid.reviewItemId,
        kind: 'REFUSE',
        actorUserId: ids.p3,
        createdAt: new Date(completedAt!.getTime() - 1),
      },
    ]);
    expect(await runReport()).toEqual({
      affected_sales: before.affected_sales! + 1,
      refused_lines: before.refused_lines! + 1,
    });
  });
});
