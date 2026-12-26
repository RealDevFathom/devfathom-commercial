/**
 * DEV-1071 — a prescription line is released for sale only when the LATEST gating decision on its
 * pharmacist review is a signature. A refusal after a signature holds the line again; a plain
 * signature cannot follow a refusal; only an independent pharmacist's reasoned override clears
 * it, and the database refuses anything else. A refusal binds the prescription line itself: a
 * removed and re-added line, a new bill and a bill at another branch stay held until the
 * override. The read-only report counts completed sales whose line was refused when the sale
 * completed.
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
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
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
  otherBranch: `br_d1071_other_${suffix}`,
  /** Rings up the prescription lines at the branch: the requester of their reviews. */
  seller: `user_d1071_seller_${suffix}`,
  /** Rings up prescription lines at the other branch. */
  sellerElsewhere: `user_d1071_seller_other_${suffix}`,
  /** A pharmacist assigned to the branch, with the dispensing right only. */
  p1: `user_d1071_p1_${suffix}`,
  /** A pharmacist assigned to the branch who also holds the safety right; refuses lines. */
  p2: `user_d1071_p2_${suffix}`,
  /** A pharmacist assigned to the branch with the safety right, who files the overrides. */
  reviewer: `user_d1071_reviewer_${suffix}`,
  /** A pharmacist-cashier at the branch who rings up a line already refused on another bill. */
  p4: `user_d1071_p4_${suffix}`,
  /** A pharmacist with the safety right, assigned only to the other branch. */
  safetyElsewhere: `user_d1071_safety_other_${suffix}`,
};
const branchOf: Record<string, string> = {
  [ids.sellerElsewhere]: ids.otherBranch,
};
const ruleSetIds: string[] = [];
const businessDate = new Date(`${workspaceToday('UTC')}T00:00:00.000Z`);
const deviceFor = (userId: string) => `device-${userId}`;
const key = () => randomBytes(8).toString('hex');
const SIGN_REQUIRED = { code: 'BAD_REQUEST', message: 'A signed pharmacist decision is required.' };
const OVERRIDE_REQUIRED = {
  code: 'FORBIDDEN',
  message: 'A refused review requires an override with a reason from a different pharmacist.',
};
const SELF_SIGN_REFUSED = {
  code: 'FORBIDDEN',
  message: 'A refused prescription review cannot be self-signed.',
};
const NEEDS_SAFETY = {
  code: 'FORBIDDEN',
  message:
    'Overriding a pharmacist’s refusal needs the Controlled medicines and safety permission at this branch.',
};
const NOT_AT_BRANCH = {
  code: 'FORBIDDEN',
  message:
    'You are not assigned to this branch. Only a pharmacist assigned to this branch can sign or decide its prescription checks.',
};
const REASON = 'Dose and indication confirmed with the prescriber.';
const report = readFileSync('scripts/reports/pharmacy-refused-at-completion.sql', 'utf8');

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
type Cart = {
  status: string;
  totals: { netMinor: number };
  lines: Array<{ saleLineId: string; prescriptionSigned?: boolean }>;
};
type SalesCaller = {
  create: (input: { branchId: string; deviceId: string }) => Promise<{ id: string }>;
  addLine: (input: Record<string, unknown>) => Promise<{ line: { id: string } }>;
  transition: (input: Record<string, unknown>) => Promise<unknown>;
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
  overturnedRefusalId: string | null;
  createdAt: Date;
};
type SignStatus = {
  lines: Array<{ reviewItemId: string; maySelfSign: boolean; mayDeclareSolo: boolean }>;
};
type DispensingCaller = {
  decideReview: (input: {
    reviewItemId: string;
    kind: string;
    reason?: string;
  }) => Promise<Decided>;
  selfSignReview: (input: { reviewItemId: string; pin: string }) => Promise<unknown>;
  counterSignStatus: (input: { branchId: string; saleId: string }) => Promise<SignStatus>;
};

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let pharmacySalesRouter: typeof import('./pharmacy-sales').pharmacySalesRouter;
let pharmacyDispensingRouter: typeof import('./pharmacy-dispensing').pharmacyDispensingRouter;
let clinicalReviewScope: typeof import('./pharmacy-dispensing').clinicalReviewScope;
let disconnect: (() => Promise<void>) | null = null;
let patientId: string;
let prescriberId: string;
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

/** A new prescription with one line for the stocked medicine; each case uses its own. */
const newPrescriptionLine = () =>
  tenant(async (db) => {
    const prescription = await db.prescription.create({
      data: {
        patientId,
        prescriberId,
        sourceKind: 'PAPER_IMAGE',
        sourceFileRef: `paper:${key()}`,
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
    return prescription.lines[0]!.id;
  });

type Bill = {
  branchId: string;
  sellerId: string;
  saleId: string;
  saleLineId: string;
  reviewItemId: string;
  netMinor: number;
};

/** Adds the prescription line to a bill (a new one unless given) and returns its review. */
function ringUp(
  prescriptionLineId: string,
  options: { sellerId?: string; saleId?: string } = {}
): Promise<Bill> {
  const sellerId = options.sellerId ?? ids.seller;
  const branchId = branchOf[sellerId] ?? ids.branch;
  return sales(sellerId, async (api, db) => {
    const saleId =
      options.saleId ?? (await api.create({ branchId, deviceId: deviceFor(sellerId) })).id;
    const added = await api.addLine({
      branchId,
      saleId,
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
    const bill = await api.counterCart({ branchId, saleId });
    return {
      branchId,
      sellerId,
      saleId,
      saleLineId: added.line.id,
      reviewItemId: review.id,
      netMinor: bill.totals.netMinor,
    };
  });
}

/** The counter never removes a prescription line from a bill; it voids the unpaid bill. */
const voidBill = (bill: Bill) =>
  sales(bill.sellerId, (api) =>
    api.transition({
      branchId: bill.branchId,
      saleId: bill.saleId,
      action: 'void',
      voidReason: { code: 'CUSTOMER_LEFT' },
    })
  );

const payInCash = (bill: Bill) =>
  sales(bill.sellerId, (api) =>
    api.tender({
      branchId: bill.branchId,
      saleId: bill.saleId,
      deviceId: deviceFor(bill.sellerId),
      businessDate,
      type: 'CASH',
      amountMinor: bill.netMinor,
      cashReceivedMinor: bill.netMinor,
      idempotencyKey: key(),
    })
  );

const signedAtCounter = (bill: Bill) =>
  sales(bill.sellerId, async (api) => {
    const cart = await api.counterCart({ branchId: bill.branchId, saleId: bill.saleId });
    return cart.lines.find((line) => line.saleLineId === bill.saleLineId)?.prescriptionSigned;
  });

const selfSign = (bill: Bill) =>
  dispensing(bill.sellerId, (api) =>
    api.selfSignReview({ reviewItemId: bill.reviewItemId, pin: '4826' })
  );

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
                 CASE WHEN $4::text = 'SIGN' THEN ($6::timestamptz AT TIME ZONE 'UTC') END,
                 $6::timestamptz AT TIME ZONE 'UTC')`,
        [
          `hist_${key()}`,
          ids.org,
          row.reviewItemId,
          row.kind,
          row.actorUserId,
          row.createdAt.toISOString(),
        ]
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

/** A transaction of its own as the restricted runtime role, left open until the test ends it. */
async function openTransaction(actorUserId: string) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  await client.query('BEGIN');
  await client.query(
    `SELECT set_config('app.current_organization_id', $1, true),
            set_config('app.current_user_id', $2, true),
            set_config('app.is_platform_admin', 'false', true)`,
    [ids.org, actorUserId]
  );
  return client;
}

/** A decision insert inside an open transaction, outside every application check. */
const insertDecision = (
  client: pg.Client,
  row: {
    reviewItemId: string;
    kind: string;
    actorUserId: string;
    reason?: string;
    overturnedRefusalId?: string | null;
  }
) =>
  client.query<{ id: string; overrideSignedAt: Date | null }>(
    `INSERT INTO pharmacy_pharmacist_review_decisions
       (id, "organizationId", "reviewItemId", kind, "actorUserId", reason, "overturnedRefusalId")
     VALUES ($1, $2, $3, $4::"PharmacyReviewDecisionKind", $5, $6, $7)
     RETURNING id, "overrideSignedAt"`,
    [
      `raw_${key()}`,
      ids.org,
      row.reviewItemId,
      row.kind,
      row.actorUserId,
      row.reason ?? null,
      row.overturnedRefusalId ?? null,
    ]
  );

/** Resolves once another session of this database is waiting for a row lock. */
async function untilWaitingForLock() {
  const probe = new pg.Client({ connectionString: databaseUrl });
  await probe.connect();
  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { rows } = await probe.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
      );
      if (rows[0]!.waiting > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('no session waited for the lock');
  } finally {
    await probe.end();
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
  clinicalReviewScope = dispensingModule.clinicalReviewScope;
  disconnect = () => db.$disconnect();
  const [role] = await withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    )
  );
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  await withPlatformDb((tx) =>
    tx.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, 'Latest Rx', 'Latest Rx', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      ids.org
    )
  );
  const template = (name: string) =>
    PHARMACY_ROLE_TEMPLATES.find((role) => role.key === name)!.capabilities;
  // The seller and the refuser also hold the safety right, so only their role in the review
  // keeps them from overriding it.
  const safety = ['pharmacy:safety'];
  const people: Array<{ id: string; roleKey: string; extra?: string[]; branchId: string }> = [
    { id: ids.seller, roleKey: 'pharmacist-cashier', extra: safety, branchId: ids.branch },
    { id: ids.sellerElsewhere, roleKey: 'pharmacist-cashier', branchId: ids.otherBranch },
    { id: ids.p1, roleKey: 'pharmacist', branchId: ids.branch },
    { id: ids.p2, roleKey: 'pharmacist', extra: safety, branchId: ids.branch },
    { id: ids.reviewer, roleKey: 'pharmacist', extra: safety, branchId: ids.branch },
    { id: ids.p4, roleKey: 'pharmacist-cashier', branchId: ids.branch },
    { id: ids.safetyElsewhere, roleKey: 'pharmacist', extra: safety, branchId: ids.otherBranch },
  ];
  await tenant(async (tx) => {
    await seedDepartments(tx, [ids.org], ['LEADERSHIP']);
    for (const [id, code] of [
      [ids.branch, 'HERE'],
      [ids.otherBranch, 'OTHER'],
    ] as const)
      await tx.pharmacyBranch.create({
        data: { id, code, name: code, addressLine: '1 Road', city: 'Lahore', provinceCode: 'PB' },
      });
    for (const person of people) {
      await tx.organizationRole.create({
        data: {
          id: `role_${person.id}`,
          key: `role_${person.id}`,
          name: person.id,
          permissions: {
            create: [...template(person.roleKey), ...(person.extra ?? [])].map((capability) => ({
              capability,
              effect: 'ALLOW',
            })),
          },
        },
      });
      await tx.user.create({
        data: {
          id: person.id,
          name: person.id,
          email: `${person.id}@example.test`,
          department: 'LEADERSHIP',
          title: 'Counter',
          organizationRoleId: `role_${person.id}`,
        },
      });
      await tx.pharmacyBranchAssignment.create({
        data: { userId: person.id, branchId: person.branchId, active: true },
      });
    }
  });
  for (const branchId of [ids.branch, ids.otherBranch])
    ruleSetIds.push(await seedPharmacyRegulatoryProfile(withPlatformDb, tenant, branchId));
  await tenant(async (tx) => {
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
    for (const [branchId, actorId] of [
      [ids.branch, ids.seller],
      [ids.otherBranch, ids.sellerElsewhere],
    ] as const) {
      const location = await tx.pharmacyStockLocation.create({
        data: { branchId, code: `MAIN-${branchId}`, name: 'Main', kind: 'STORE' },
      });
      await ledger.receiveLot(
        tx,
        { organizationId: ids.org, branchId, actorId },
        {
          manufacturingBatchId: batch.id,
          packLevelId: packLevel.id,
          stockLocationId: location.id,
          unitsPerPack: 10,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: `INV-${branchId}`,
          unitCostMinor: 100,
          printedMrpMinor: 2000,
          receivedExpiresAt: new Date('2028-10-01T00:00:00.000Z'),
          receivedExpiryPrecision: 'DAY',
          quantityUnits: 2000,
          idempotencyKey: `receipt-${branchId}`,
          receivedAt: new Date('2026-02-01T00:00:00.000Z'),
        }
      );
    }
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
    prescriberId = prescriber.id;
  });
  for (const sellerId of [ids.seller, ids.sellerElsewhere, ids.p4])
    await sales(sellerId, (api) =>
      api.openDrawer({
        branchId: branchOf[sellerId] ?? ids.branch,
        deviceId: deviceFor(sellerId),
        businessDate,
        openingFloatMinor: 0,
      })
    );
}, 120_000);

afterAll(async () => {
  if (databaseUrl) await retirePharmacyRegulatoryRules(withPlatformDb, ruleSetIds);
  await disconnect?.();
});

describeIfDatabase('the latest pharmacist decision releases a prescription line (DEV-1071)', () => {
  it('holds a signed line again after a refusal, through a later clinical note', async () => {
    const bill = await ringUp(await newPrescriptionLine());
    await decide(ids.p1, bill.reviewItemId, 'SIGN');
    expect(await signedAtCounter(bill)).toBe(true);
    await decide(ids.p2, bill.reviewItemId, 'REFUSE', 'Interacts with the current medicines.');
    await decide(ids.p1, bill.reviewItemId, 'COUNSEL', 'Patient counselled.');
    expect(await signedAtCounter(bill)).toBe(false);
    await expect(payInCash(bill)).rejects.toMatchObject(SIGN_REQUIRED);
    // A separate completion path must still refuse after tender has checked the bill.
    const { completePaidPharmacySale, completionSaleInclude } =
      await import('@/lib/pharmacy/sale-completion');
    await expect(
      tenant(async (db) => {
        await db.$queryRaw`SELECT id FROM pharmacy_sales
          WHERE "organizationId"=${ids.org} AND id=${bill.saleId} FOR UPDATE`;
        const sale = await db.pharmacySale.findFirstOrThrow({
          where: { id: bill.saleId },
          include: completionSaleInclude,
        });
        await completePaidPharmacySale(
          db,
          { organizationId: ids.org, branchId: bill.branchId, actorId: bill.sellerId },
          sale,
          { deviceId: deviceFor(bill.sellerId), businessDate }
        );
      })
    ).rejects.toMatchObject({
      code: 'PHARMACIST_APPROVAL_REQUIRED',
      refused: true,
    });
    expect(
      await tenant((db) => db.pharmacySale.findFirstOrThrow({ where: { id: bill.saleId } }))
    ).toMatchObject({ status: 'OPEN', completedAt: null });
  });

  it('checks the current refusal before replaying a signature or override, and permits a new refusal after release', async () => {
    const { reviewItemId } = await ringUp(await newPrescriptionLine());
    const sign = () => decide(ids.p1, reviewItemId, 'SIGN');
    const refuse = () => decide(ids.p2, reviewItemId, 'REFUSE', 'Dose too high.');
    const override = () => decide(ids.reviewer, reviewItemId, 'OVERRIDE', REASON);
    const signature = await sign();
    expect((await sign()).id).toBe(signature.id);
    const first = await refuse();
    expect((await refuse()).id).toBe(first.id);
    await expect(sign()).rejects.toMatchObject(OVERRIDE_REQUIRED);
    const released = await override();
    expect((await override()).id).toBe(released.id);
    const second = await refuse();
    expect(second.id).not.toBe(first.id);
    expect((await refuse()).id).toBe(second.id);
    await expect(override()).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(sign()).rejects.toMatchObject(OVERRIDE_REQUIRED);
    expect(await decisions(reviewItemId)).toHaveLength(4);
  });

  it('refuses a plain signature and a self-signature after a refusal, in the app and the database', async () => {
    const bill = await ringUp(await newPrescriptionLine());
    await decide(ids.p2, bill.reviewItemId, 'REFUSE', 'Not for this patient.');
    await expect(selfSign(bill)).rejects.toMatchObject(SELF_SIGN_REFUSED);
    await expect(decide(ids.p1, bill.reviewItemId, 'SIGN')).rejects.toMatchObject(
      OVERRIDE_REQUIRED
    );
    await expect(rawDecision(bill.reviewItemId, 'SIGN', ids.p1)).rejects.toThrow(
      /independent override/
    );
    expect(await decisions(bill.reviewItemId)).toEqual([{ actorUserId: ids.p2, kind: 'REFUSE' }]);
    await expect(payInCash(bill)).rejects.toMatchObject(SIGN_REQUIRED);
  });

  it('releases only a reasoned override by a safety holder at the branch other than the refuser and the seller, audited', async () => {
    const bill = await ringUp(await newPrescriptionLine());
    const refusal = await decide(ids.p2, bill.reviewItemId, 'REFUSE', 'Dose too high.');
    for (const userId of [ids.p2, ids.seller])
      await expect(decide(userId, bill.reviewItemId, 'OVERRIDE', REASON)).rejects.toMatchObject(
        OVERRIDE_REQUIRED
      );
    await expect(decide(ids.reviewer, bill.reviewItemId, 'OVERRIDE')).rejects.toMatchObject(
      OVERRIDE_REQUIRED
    );
    // A dispensing pharmacist without the safety right, and a safety holder who is not admitted
    // to this branch, may not override it.
    await expect(decide(ids.p1, bill.reviewItemId, 'OVERRIDE', REASON)).rejects.toMatchObject(
      NEEDS_SAFETY
    );
    await expect(
      decide(ids.safetyElsewhere, bill.reviewItemId, 'OVERRIDE', REASON)
    ).rejects.toMatchObject(NOT_AT_BRANCH);
    expect(await decisions(bill.reviewItemId)).toEqual([{ actorUserId: ids.p2, kind: 'REFUSE' }]);
    // The database holds the same rule for a write that skips the application.
    for (const [actor, reason] of [
      [ids.p2, REASON],
      [ids.reviewer, '   '],
    ] as const)
      await expect(rawDecision(bill.reviewItemId, 'OVERRIDE', actor, reason)).rejects.toThrow(
        /different pharmacist and a reason/
      );
    // The seller's own decision is refused first by the self-approval guard.
    await expect(rawDecision(bill.reviewItemId, 'OVERRIDE', ids.seller, REASON)).rejects.toThrow(
      /requesting cashier cannot approve/
    );
    vi.mocked(recordTrpcAudit).mockClear();
    const override = await decide(ids.reviewer, bill.reviewItemId, 'OVERRIDE', REASON);
    expect(override).toMatchObject({
      kind: 'OVERRIDE',
      reason: REASON,
      actorUserId: ids.reviewer,
      overrideSignedAt: expect.any(Date),
      overturnedRefusalId: refusal.id,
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

  it('refuses an override filed while a new refusal of the line commits, and one naming a stale refusal', async () => {
    const prescriptionLineId = await newPrescriptionLine();
    const billA = await ringUp(prescriptionLineId);
    const billB = await ringUp(prescriptionLineId);
    // Nothing is in force on the line yet: the override names no refusal. A new refusal on bill B
    // commits while that override waits for the prescription line.
    const refusing = await openTransaction(ids.p2);
    const overriding = await openTransaction(ids.p1);
    try {
      await insertDecision(refusing, {
        reviewItemId: billB.reviewItemId,
        kind: 'REFUSE',
        actorUserId: ids.p2,
        reason: 'Duplicate therapy.',
      });
      const override = insertDecision(overriding, {
        reviewItemId: billA.reviewItemId,
        kind: 'OVERRIDE',
        actorUserId: ids.p1,
        reason: REASON,
        overturnedRefusalId: null,
      });
      override.catch(() => undefined);
      await untilWaitingForLock();
      await refusing.query('COMMIT');
      await expect(override).rejects.toThrow(/must name the refusal in force/);
    } finally {
      await overriding.query('ROLLBACK').catch(() => undefined);
      await Promise.all([refusing.end(), overriding.end()]);
    }
    expect(await decisions(billA.reviewItemId)).toEqual([]);
    expect(await signedAtCounter(billA)).toBe(false);

    // The override names the refusal it was approved against, but a newer refusal commits first.
    const [first] = await tenant((db) =>
      db.pharmacyPharmacistReviewDecision.findMany({
        where: { reviewItemId: billB.reviewItemId, kind: 'REFUSE' },
        select: { id: true },
      })
    );
    const refusingAgain = await openTransaction(ids.reviewer);
    const stale = await openTransaction(ids.p1);
    try {
      await insertDecision(refusingAgain, {
        reviewItemId: billB.reviewItemId,
        kind: 'REFUSE',
        actorUserId: ids.reviewer,
        reason: 'Still contraindicated.',
      });
      const override = insertDecision(stale, {
        reviewItemId: billA.reviewItemId,
        kind: 'OVERRIDE',
        actorUserId: ids.p1,
        reason: REASON,
        overturnedRefusalId: first!.id,
      });
      override.catch(() => undefined);
      await untilWaitingForLock();
      await refusingAgain.query('COMMIT');
      await expect(override).rejects.toThrow(/must name the refusal in force/);
    } finally {
      await stale.query('ROLLBACK').catch(() => undefined);
      await Promise.all([refusingAgain.end(), stale.end()]);
    }
    expect(await decisions(billA.reviewItemId)).toEqual([]);
    expect(await signedAtCounter(billA)).toBe(false);
  });

  it('refuses an override naming a refusal when none is in force', async () => {
    const bill = await ringUp(await newPrescriptionLine());
    const other = await ringUp(await newPrescriptionLine());
    const refusal = await decide(ids.p2, other.reviewItemId, 'REFUSE', 'Not for this patient.');
    const client = await openTransaction(ids.p1);
    try {
      await expect(
        insertDecision(client, {
          reviewItemId: bill.reviewItemId,
          kind: 'OVERRIDE',
          actorUserId: ids.p1,
          reason: REASON,
          overturnedRefusalId: refusal.id,
        })
      ).rejects.toThrow(/no refusal is in force/);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  it('stamps an override signature only on an override of a refusal', async () => {
    const bill = await ringUp(await newPrescriptionLine());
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

describeIfDatabase(
  'a refusal binds the prescription line on every bill and branch (DEV-1071)',
  () => {
    /** Every way to sell the refused line again is held, and nothing releases it but an override. */
    async function expectHeld(bill: Bill, refusedBy: string) {
      expect(await signedAtCounter(bill)).toBe(false);
      await expect(payInCash(bill)).rejects.toMatchObject(SIGN_REQUIRED);
      // Another pharmacist's plain signature: refused by the app and by the database.
      await expect(decide(ids.p1, bill.reviewItemId, 'SIGN')).rejects.toMatchObject(
        OVERRIDE_REQUIRED
      );
      await expect(rawDecision(bill.reviewItemId, 'SIGN', ids.p1)).rejects.toThrow(
        /independent override/
      );
      // The seller's own signature under the solo rule is refused before any PIN is checked.
      await expect(selfSign(bill)).rejects.toMatchObject(SELF_SIGN_REFUSED);
      const status = await dispensing(bill.sellerId, (api) =>
        api.counterSignStatus({ branchId: bill.branchId, saleId: bill.saleId })
      );
      // Every waiting line of the bill (the refused one among them) is closed to the seller.
      expect(status.lines.map((line) => line.reviewItemId)).toContain(bill.reviewItemId);
      for (const line of status.lines)
        expect(line).toMatchObject({ maySelfSign: false, mayDeclareSolo: false });
      // The refuser cannot clear their own refusal on the new item either.
      await expect(decide(refusedBy, bill.reviewItemId, 'OVERRIDE', REASON)).rejects.toMatchObject(
        OVERRIDE_REQUIRED
      );
      await expect(rawDecision(bill.reviewItemId, 'OVERRIDE', refusedBy, REASON)).rejects.toThrow(
        /different pharmacist and a reason/
      );
      expect(await decisions(bill.reviewItemId)).toEqual([]);
    }

    it('holds a re-added line, a new bill and a bill at another branch until an override', async () => {
      const prescriptionLineId = await newPrescriptionLine();
      const first = await ringUp(prescriptionLineId);
      await decide(ids.p2, first.reviewItemId, 'REFUSE', 'Contraindicated for this patient.');

      // Add the same prescription line again on the same bill.
      const readded = await ringUp(prescriptionLineId, { saleId: first.saleId });
      expect(readded.reviewItemId).not.toBe(first.reviewItemId);
      await expectHeld(readded, ids.p2);

      // A new bill at the same branch.
      const newBill = await ringUp(prescriptionLineId);
      await expectHeld(newBill, ids.p2);

      // A bill at another branch of the same pharmacy.
      const elsewhere = await ringUp(prescriptionLineId, { sellerId: ids.sellerElsewhere });
      expect(elsewhere.branchId).toBe(ids.otherBranch);
      expect(await signedAtCounter(elsewhere)).toBe(false);
      await expect(payInCash(elsewhere)).rejects.toMatchObject(SIGN_REQUIRED);
      await expect(selfSign(elsewhere)).rejects.toMatchObject(SELF_SIGN_REFUSED);
      await expect(rawDecision(elsewhere.reviewItemId, 'SIGN', ids.p1)).rejects.toThrow(
        /independent override/
      );

      // The reasoned override of a pharmacist other than the refuser and the seller clears the
      // prescription line: the bill it was filed on is sold, and the line can be signed again.
      await decide(ids.reviewer, newBill.reviewItemId, 'OVERRIDE', REASON);
      expect(await signedAtCounter(newBill)).toBe(true);
      await expect(payInCash(newBill)).resolves.toMatchObject({ settled: true });
      await decide(ids.p1, readded.reviewItemId, 'SIGN');
      // The refused line on that bill keeps its own refusal until it is overridden too.
      await expect(payInCash(readded)).rejects.toMatchObject(SIGN_REQUIRED);
      await decide(ids.reviewer, first.reviewItemId, 'OVERRIDE', REASON);
      await expect(payInCash(readded)).resolves.toMatchObject({ settled: true });
    });

    it('reinstates a repeated refusal after a different bill cleared the line-wide hold', async () => {
      const prescriptionLineId = await newPrescriptionLine();
      const first = await ringUp(prescriptionLineId);
      const second = await ringUp(prescriptionLineId);
      const refuse = () => decide(ids.p2, first.reviewItemId, 'REFUSE', 'Dose too high.');
      const original = await refuse();
      await decide(ids.reviewer, second.reviewItemId, 'OVERRIDE', REASON);
      expect(await signedAtCounter(second)).toBe(true);
      const renewed = await refuse();
      expect(renewed.id).not.toBe(original.id);
      expect((await refuse()).id).toBe(renewed.id);
      expect(await signedAtCounter(second)).toBe(false);
      await expect(payInCash(second)).rejects.toMatchObject(SIGN_REQUIRED);
    });

    it('bars whoever rang up any refused bill of the line from overriding it on another bill', async () => {
      const prescriptionLineId = await newPrescriptionLine();
      // R (the seller, who holds the safety right) rings up the line; P2 refuses it.
      const first = await ringUp(prescriptionLineId);
      await decide(ids.p2, first.reviewItemId, 'REFUSE', 'Contraindicated for this patient.');
      // P4 rings the same prescription line up on a new bill. R did not ring up this bill, but
      // rang up the refused one, so R may not overturn the refusal here either.
      const second = await ringUp(prescriptionLineId, { sellerId: ids.p4 });
      await expect(
        decide(ids.seller, second.reviewItemId, 'OVERRIDE', REASON)
      ).rejects.toMatchObject(OVERRIDE_REQUIRED);
      const [refusal] = await tenant((db) =>
        db.pharmacyPharmacistReviewDecision.findMany({
          where: { reviewItemId: first.reviewItemId, kind: 'REFUSE' },
          select: { id: true },
        })
      );
      const client = await openTransaction(ids.seller);
      try {
        await expect(
          insertDecision(client, {
            reviewItemId: second.reviewItemId,
            kind: 'OVERRIDE',
            actorUserId: ids.seller,
            reason: REASON,
            overturnedRefusalId: refusal!.id,
          })
        ).rejects.toThrow(/different pharmacist and a reason/);
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
      expect(await decisions(second.reviewItemId)).toEqual([]);
      // A third pharmacist with the safety right, who rang up neither bill, may.
      await decide(ids.reviewer, second.reviewItemId, 'OVERRIDE', REASON);
      expect(await signedAtCounter(second)).toBe(true);
    });

    it('holds a bill signed earlier once the same prescription line is refused on another bill', async () => {
      const prescriptionLineId = await newPrescriptionLine();
      const signedEarlier = await ringUp(prescriptionLineId);
      await decide(ids.p1, signedEarlier.reviewItemId, 'SIGN');
      expect(await signedAtCounter(signedEarlier)).toBe(true);
      const refused = await ringUp(prescriptionLineId);
      await decide(ids.p2, refused.reviewItemId, 'REFUSE', 'Duplicate therapy.');
      expect(await signedAtCounter(signedEarlier)).toBe(false);
      await expect(payInCash(signedEarlier)).rejects.toMatchObject(SIGN_REQUIRED);
    });
  }
);

describeIfDatabase('what counts as awaiting review (DEV-1071)', () => {
  /** The dashboard tile's set for the branch, and the shared rule the owner report counts. */
  const pending = (bill: Bill) =>
    withTenantDb(
      ids.org,
      async (db) => {
        const scope = await clinicalReviewScope({ db, ...context(ids.p1) } as never, [ids.branch]);
        const [rule] = await db.$queryRaw<Array<{ pending: boolean }>>`
          SELECT pharmacy_rx_review_pending(${ids.org}, ${bill.reviewItemId}) AS pending`;
        const onTile = (scope.id as { in: string[] }).in.includes(bill.reviewItemId);
        expect(onTile).toBe(rule!.pending);
        const queue = await pharmacyDispensingRouter
          .createCaller({ db, ...context(ids.p1) } as never)
          .reviewQueue();
        expect(queue.items.find((item) => item.id === bill.reviewItemId)?.awaitingReview).toBe(
          onTile
        );
        return onTile;
      },
      { timeout: 60_000, userId: ids.p1 }
    );

  it('counts an undecided review and an open refusal on a live bill, and nothing else', async () => {
    const undecided = await ringUp(await newPrescriptionLine());
    expect(await pending(undecided)).toBe(true);

    // Signed, then refused: waiting for an override while the bill is open.
    const refused = await ringUp(await newPrescriptionLine());
    await decide(ids.p1, refused.reviewItemId, 'SIGN');
    expect(await pending(refused)).toBe(false);
    await decide(ids.p2, refused.reviewItemId, 'REFUSE', 'Interacts with current medicines.');
    expect(await pending(refused)).toBe(true);
    // Overridden: no longer waiting.
    await decide(ids.reviewer, refused.reviewItemId, 'OVERRIDE', REASON);
    expect(await pending(refused)).toBe(false);

    // A refusal whose bill was voided no longer waits.
    const voided = await ringUp(await newPrescriptionLine());
    await decide(ids.p2, voided.reviewItemId, 'REFUSE', 'Not for this patient.');
    expect(await pending(voided)).toBe(true);
    await voidBill(voided);
    expect(await pending(voided)).toBe(false);

    // A refusal given after the sale completed no longer waits either.
    const completed = await ringUp(await newPrescriptionLine());
    await decide(ids.p1, completed.reviewItemId, 'SIGN');
    await payInCash(completed);
    await decide(ids.p2, completed.reviewItemId, 'REFUSE', 'Reviewed after the sale.');
    expect(await pending(completed)).toBe(false);

    // A signed bill held by a refusal of its prescription line on another bill waits.
    const prescriptionLineId = await newPrescriptionLine();
    const signed = await ringUp(prescriptionLineId);
    await decide(ids.p1, signed.reviewItemId, 'SIGN');
    expect(await pending(signed)).toBe(false);
    const other = await ringUp(prescriptionLineId);
    await decide(ids.p2, other.reviewItemId, 'REFUSE', 'Duplicate therapy.');
    expect(await pending(signed)).toBe(true);
  });
});

describeIfOwner('historical decisions and the read-only report (DEV-1071)', () => {
  it('holds a historical review whose signature and refusal share a timestamp', async () => {
    const bill = await ringUp(await newPrescriptionLine());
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

  it('counts only sales completed while their line was refused, on any bill of the line', async () => {
    const before = await runReport();
    // Signed and paid: the signature is the decision in force at completion.
    const prescriptionLineId = await newPrescriptionLine();
    const paid = await ringUp(prescriptionLineId);
    await decide(ids.p1, paid.reviewItemId, 'SIGN');
    await payInCash(paid);
    const { completedAt } = await tenant((db) =>
      db.pharmacySale.findFirstOrThrow({
        where: { id: paid.saleId },
        select: { completedAt: true },
      })
    );
    // A refusal recorded after completion, on this bill or another, does not change what was in
    // force then.
    await decide(ids.p2, paid.reviewItemId, 'REFUSE', 'Reviewed after the sale.');
    expect(await runReport()).toEqual(before);
    // A refusal of the same prescription line on another bill, in force when this sale
    // completed (written as history), is counted once.
    const other = await ringUp(prescriptionLineId);
    await writeHistoricalDecisions([
      {
        reviewItemId: other.reviewItemId,
        kind: 'REFUSE',
        actorUserId: ids.reviewer,
        createdAt: new Date(completedAt!.getTime() - 1),
      },
    ]);
    expect(await runReport()).toEqual({
      affected_sales: before.affected_sales! + 1,
      refused_lines: before.refused_lines! + 1,
    });
  });
});
