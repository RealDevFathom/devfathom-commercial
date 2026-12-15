/**
 * A voided prescription sale gives the prescription quantity back.
 *
 * A fill is bound to the sale line that dispensed it. Voiding the sale marks the fill reversed
 * once, inside the void, so the prescription's remaining quantity and repeats come back exactly
 * once and the fill number is never reused. Real router, real triggers, PostgreSQL as a
 * NOSUPERUSER NOBYPASSRLS role. Skipped unless TEST_DATABASE_URL is set.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
const DAY = 24 * 60 * 60 * 1000;
const key = () => randomBytes(8).toString('hex');

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
type Medicine = { medicineId: string; presentationId: string; packLevelId: string };
type Tenant = {
  org: string;
  branch: string;
  pharmacist: string;
  reviewer: string;
  device: string;
  patient: string;
  prescriber: string;
  staffProfileId: string;
  secret: string;
  medicine: Medicine;
};
type SalesCaller = {
  create: (input: { branchId: string; deviceId: string }) => Promise<{ id: string }>;
  addLine: (input: Record<string, unknown>) => Promise<{ line: { id: string } }>;
  transition: (input: Record<string, unknown>) => Promise<unknown>;
};

const tenant = (tag: string) => ({
  org: `org_rxvoid_${tag}_${suffix}`,
  branch: `br_rxvoid_${tag}_${suffix}`,
  pharmacist: `user_rxvoid_ph_${tag}_${suffix}`,
  reviewer: `user_rxvoid_rv_${tag}_${suffix}`,
  device: `device-rxvoid-${tag}-${suffix}`,
});
const identities = { a: tenant('a'), b: tenant('b') };
const rulesIds = [identities.a.branch, identities.b.branch].map(
  (branch) => pharmacyRegulatoryFixture(branch).rules.id
);
let A!: Tenant;
let B!: Tenant;

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let pharmacySalesRouter: typeof import('./pharmacy-sales').pharmacySalesRouter;
let disconnect: (() => Promise<void>) | null = null;

function context(db: ScopedDb, t: Tenant, userId: string) {
  return {
    db,
    entitlements: {
      organizationId: t.org,
      enabledModules: ['pharmacy-counter'],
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
        organizationId: t.org,
      },
    },
    organization: { id: t.org, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
}

function act<T>(t: Tenant, userId: string, run: (api: SalesCaller) => Promise<T>) {
  return withTenantDb(
    t.org,
    (db) =>
      run(
        pharmacySalesRouter.createCaller(context(db, t, userId) as never) as unknown as SalesCaller
      ),
    { timeout: 60_000, userId }
  );
}

/** A prescription line for the tenant's controlled medicine, valid now. */
async function prescriptionLine(t: Tenant, units: number, repeats: number): Promise<string> {
  const now = Date.now();
  return withTenantDb(t.org, async (tx) => {
    const prescription = await tx.prescription.create({
      data: {
        organizationId: t.org,
        patientId: t.patient,
        prescriberId: t.prescriber,
        sourceKind: 'PAPER_IMAGE',
        sourceFileRef: `paper:${key()}`,
        validFrom: new Date(now - 30 * DAY),
        validUntil: new Date(now + 365 * DAY),
        authorizedRepeats: repeats,
        capturedByUserId: t.pharmacist,
        lines: {
          create: {
            lineNumber: 1,
            medicineId: t.medicine.medicineId,
            presentationId: t.medicine.presentationId,
            authorizedCanonicalUnits: units,
            directions: 'One capsule three times a day',
          },
        },
      },
      include: { lines: true },
    });
    return prescription.lines[0]!.id;
  });
}

const newSale = (t: Tenant) =>
  act(t, t.pharmacist, (api) => api.create({ branchId: t.branch, deviceId: t.device })).then(
    (sale) => sale.id
  );

/**
 * A fresh approval code from the witness. A code can be used once per 30 seconds, and the fixture
 * reuses one authenticator, so its replay guard is cleared before each use.
 */
async function witnessCode(t: Tenant) {
  const { fixtureTotp } = await import('../../../tests/fixtures/restaurant-totp');
  await withTenantDb(t.org, (db) =>
    db.approvalAuthenticator.updateMany({
      where: { userId: t.reviewer },
      data: { lastUsedStep: null },
    })
  );
  return fixtureTotp(t.secret);
}

/** Adds one strip (10 units) of the controlled medicine against `prescriptionLineId`. */
async function addControlled(t: Tenant, saleId: string, prescriptionLineId: string) {
  const pin = await witnessCode(t);
  return act(t, t.pharmacist, (api) =>
    api.addLine({
      branchId: t.branch,
      saleId,
      medicineId: t.medicine.medicineId,
      presentationId: t.medicine.presentationId,
      packLevelId: t.medicine.packLevelId,
      saleUnit: 'STRIP',
      quantity: 1,
      canonicalUnitsPerSaleUnit: 10,
      idempotencyKey: key(),
      controlledAuthorization: {
        patientId: t.patient,
        patientAddress: { useAddressOnFile: true },
        prescriptionLineId,
        staffProfileId: t.staffProfileId,
        pin,
        emergency: false,
        rxSerialWritten: true,
      },
    })
  );
}

async function voidSale(t: Tenant, saleId: string) {
  const pin = await witnessCode(t);
  const result = await act(t, t.pharmacist, (api) =>
    api.transition({
      branchId: t.branch,
      saleId,
      action: 'void',
      voidReason: { code: 'OTHER', note: 'Patient cancelled before payment' },
      controlledWitness: { staffProfileId: t.staffProfileId, pin },
    })
  );
  // A refused void comes back as `blocked` rather than throwing.
  expect(result).not.toHaveProperty('blocked');
  return result;
}

const fillsOf = (t: Tenant, prescriptionLineId: string) =>
  withTenantDb(t.org, (db) =>
    db.prescriptionFill.findMany({
      where: { prescriptionLineId },
      orderBy: { fillSequence: 'asc' },
    })
  );

async function remaining(t: Tenant, prescriptionLineId: string) {
  const { readCounterPatientPanel } = await import('@/lib/pharmacy/counter-prescriptions');
  return withTenantDb(t.org, async (db) => {
    const panel = await readCounterPatientPanel(db, t.org, t.patient);
    const lines = panel.prescriptions.flatMap((prescription) => prescription.lines);
    return lines.find((candidate) => candidate.prescriptionLineId === prescriptionLineId)!
      .remainingAuthorizedUnits;
  });
}

/** A sale line that no longer fits the prescription comes back `blocked`; it is not thrown. */
async function expectExhausted(t: Tenant, prescriptionLineId: string) {
  const saleId = await newSale(t);
  await expect(addControlled(t, saleId, prescriptionLineId)).resolves.toEqual({
    blocked: 'Prescription quantity or repeat allowance is exhausted.',
  });
}

async function seedTenant(t: ReturnType<typeof tenant>, tag: string): Promise<Tenant> {
  const scoped = await import('@/lib/tenancy/scoped-db');
  const ledger = await import('@/lib/pharmacy/stock-ledger');
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { generateTotpSecret } = await import('@/lib/totp');
  const { encryptSecret } = await import('@/lib/secret-crypto');
  const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
  const { rules, profile } = pharmacyRegulatoryFixture(t.branch);
  await scoped.withPlatformDb(async (tx) => {
    await tx.jurisdictionRuleSet.create({ data: rules });
    await tx.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, 'Rx void release', 'Rx void release', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      t.org
    );
  });
  const secret = generateTotpSecret();
  return scoped.withTenantDb(t.org, async (tx) => {
    await seedDepartments(tx, [t.org], ['LEADERSHIP']);
    await tx.pharmacyBranch.create({
      data: {
        id: t.branch,
        code: 'RX',
        name: `Rx counter ${tag}`,
        addressLine: '1 Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await tx.branchRegulatoryProfile.create({
      data: { ...profile, premises: { addressLine: '1 Road', city: 'Lahore' } },
    });
    for (const userId of [t.pharmacist, t.reviewer]) {
      await tx.organizationRole.create({
        data: {
          id: `role_${userId}`,
          key: `role_${userId}`,
          name: userId,
          permissions: {
            create: ['pharmacy:dispense', 'pharmacy:counter'].map((capability) => ({
              capability,
              effect: 'ALLOW' as const,
            })),
          },
        },
      });
      await tx.user.create({
        data: {
          id: userId,
          name: userId,
          email: `${userId}@example.test`,
          department: 'LEADERSHIP',
          title: 'Counter',
          organizationRoleId: `role_${userId}`,
        },
      });
      await tx.pharmacyBranchAssignment.create({ data: { userId, branchId: t.branch } });
    }
    await tx.pharmacyDrawerSession.create({
      data: {
        branchId: t.branch,
        deviceId: t.device,
        businessDate: new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`),
        openingFloatMinor: 0,
        openedByActorId: t.pharmacist,
      },
    });
    const medicine = await tx.medicine.create({
      data: {
        productName: `Tramadol 50mg ${tag} ${suffix}`,
        productFamily: 'PHARMACEUTICAL',
        rx: false,
        controlled: true,
        saleable: true,
        presentations: { create: { presentation: 'Capsule, 10 per strip' } },
      },
      include: { presentations: true },
    });
    const packLevel = await tx.packLevel.create({
      data: {
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `strip-${medicine.id}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const location = await tx.pharmacyStockLocation.create({
      data: { branchId: t.branch, code: `MAIN-${medicine.id}`, name: 'Main', kind: 'STORE' },
    });
    const batch = await tx.pharmacyManufacturingBatch.create({
      data: {
        medicineId: medicine.id,
        batchNumber: `B-${medicine.id}`,
        expiresAt: new Date('2028-10-01T00:00:00.000Z'),
        expiryPrecision: 'DAY',
      },
    });
    await ledger.receiveLot(
      tx,
      { organizationId: t.org, branchId: t.branch, actorId: t.pharmacist },
      {
        manufacturingBatchId: batch.id,
        packLevelId: packLevel.id,
        stockLocationId: location.id,
        unitsPerPack: 10,
        supplierName: 'Distributor Ltd',
        supplierInvoiceRef: `INV-${medicine.id}`,
        unitCostMinor: 100,
        printedMrpMinor: 2000,
        receivedExpiresAt: new Date('2028-10-01T00:00:00.000Z'),
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 400,
        idempotencyKey: `receipt-${medicine.id}`,
        receivedAt: new Date('2026-02-01T00:00:00.000Z'),
      }
    );
    const patient = await tx.pharmacyPatient.create({
      data: {
        displayName: `Synthetic controlled patient ${tag}`,
        address: '42 Synthetic Test Street',
        cnic: '00000-0000000-0',
      },
    });
    for (const purpose of ['DISPENSING', 'REMINDERS'] as const)
      await tx.patientConsent.create({
        data: {
          patientId: patient.id,
          purpose,
          channel: purpose === 'REMINDERS' ? 'WHATSAPP' : 'IN_PERSON',
          version: 1,
          granted: true,
          recordedByUserId: t.pharmacist,
        },
      });
    const prescriber = await tx.pharmacyPrescriber.create({
      data: { name: 'Dr Sana Malik', registrationNumber: `PMDC-${tag}-${suffix}` },
    });
    const staff = await tx.restaurantStaffProfile.create({
      data: { userId: t.reviewer, displayName: 'Synthetic witness' },
    });
    await tx.restaurantOperatorCredential.create({
      data: {
        staffProfileId: staff.id,
        type: 'PIN',
        credentialHash: await hashOperatorCredential('PIN', '4628'),
      },
    });
    await tx.approvalAuthenticator.create({
      data: {
        userId: t.reviewer,
        encryptedSecret: encryptSecret(secret),
        enabledAt: new Date(),
      },
    });
    return {
      ...t,
      patient: patient.id,
      prescriber: prescriber.id,
      staffProfileId: staff.id,
      secret,
      medicine: {
        medicineId: medicine.id,
        presentationId: medicine.presentations[0]!.id,
        packLevelId: packLevel.id,
      },
    };
  });
}

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const sales = await import('./pharmacy-sales');
  const { db } = await import('@/lib/db');
  withTenantDb = scoped.withTenantDb;
  withPlatformDb = scoped.withPlatformDb;
  pharmacySalesRouter = sales.pharmacySalesRouter;
  disconnect = () => db.$disconnect();
  const [role] = await withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    )
  );
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  A = await seedTenant(identities.a, 'a');
  B = await seedTenant(identities.b, 'b');
}, 120_000);

afterAll(async () => {
  if (databaseUrl) await retirePharmacyRegulatoryRules(withPlatformDb, rulesIds);
  await disconnect?.();
});

describeIfDatabase('a voided prescription sale gives the prescription quantity back', () => {
  it('binds the fill to its sale line, and a void releases quantity and repeats exactly once', async () => {
    const lineId = await prescriptionLine(A, 10, 0);
    const first = await newSale(A);
    const added = await addControlled(A, first, lineId);

    const [fill] = await fillsOf(A, lineId);
    expect(fill).toMatchObject({
      saleLineId: added.line.id,
      fillSequence: 1,
      quantityCanonicalUnits: 10,
      reversedAt: null,
      reversedByUserId: null,
    });
    // The whole prescription is used up: a second sale is refused.
    expect(await remaining(A, lineId)).toBe(0);
    await expectExhausted(A, lineId);

    // Controlled register entries as they stood before the void.
    const registerBefore = await withTenantDb(A.org, (db) =>
      db.pharmacyControlledRegisterEntry.findMany({
        where: { prescriptionLineId: lineId },
        orderBy: { serial: 'asc' },
      })
    );
    expect(registerBefore).toHaveLength(1);

    await voidSale(A, first);

    const afterVoid = await fillsOf(A, lineId);
    expect(afterVoid).toHaveLength(1);
    expect(afterVoid[0]).toMatchObject({
      id: fill!.id,
      saleLineId: added.line.id,
      fillSequence: 1,
      quantityCanonicalUnits: 10,
      reversedByUserId: A.pharmacist,
    });
    expect(afterVoid[0]!.reversedAt).toBeInstanceOf(Date);
    // The quantity and the repeat are back.
    expect(await remaining(A, lineId)).toBe(10);

    // The same quantity can be dispensed again, once, under a new fill number.
    const second = await newSale(A);
    const reused = await addControlled(A, second, lineId);
    const afterReuse = await fillsOf(A, lineId);
    expect(afterReuse.map((row) => row.fillSequence)).toEqual([1, 2]);
    expect(afterReuse[1]).toMatchObject({ saleLineId: reused.line.id, reversedAt: null });
    expect(await remaining(A, lineId)).toBe(0);
    await expectExhausted(A, lineId);

    // Voiding the first sale again changes nothing: the sale is already void.
    await expect(voidSale(A, first)).rejects.toMatchObject({ message: expect.any(String) });
    expect((await fillsOf(A, lineId)).filter((row) => row.reversedAt)).toHaveLength(1);
    expect(await remaining(A, lineId)).toBe(0);

    // Controlled register entries that existed before the void are untouched by the release.
    const registerAfter = await withTenantDb(A.org, (db) =>
      db.pharmacyControlledRegisterEntry.findMany({
        where: { prescriptionLineId: lineId, id: { in: registerBefore.map((row) => row.id) } },
        orderBy: { serial: 'asc' },
      })
    );
    expect(registerAfter).toEqual(registerBefore);
  });

  it('gives a repeat back too: a one-fill prescription with repeats keeps its allowance', async () => {
    const lineId = await prescriptionLine(A, 10, 1);
    // Two fills of 10 are allowed in events, but only 10 units in total.
    const sale = await newSale(A);
    await addControlled(A, sale, lineId);
    await voidSale(A, sale);
    await addControlled(A, await newSale(A), lineId);
    expect((await fillsOf(A, lineId)).map((row) => [row.fillSequence, !!row.reversedAt])).toEqual([
      [1, true],
      [2, false],
    ]);
  });

  it('refuses a second reversal, an undo, and any other change to a fill', async () => {
    const lineId = await prescriptionLine(A, 10, 0);
    const sale = await newSale(A);
    await addControlled(A, sale, lineId);
    await voidSale(A, sale);
    const [fill] = await fillsOf(A, lineId);
    expect(fill!.reversedAt).not.toBeNull();

    const attempt = (update: string) =>
      withTenantDb(A.org, (db) =>
        db.$executeRawUnsafe(
          `UPDATE pharmacy_prescription_fills SET ${update} WHERE id = $1`,
          fill!.id
        )
      );
    // Reversed already: a second reversal, another reverser and an undo are all refused.
    await expect(attempt(`"reversedAt" = now()`)).rejects.toThrow(/append-only/);
    await expect(attempt(`"reversedByUserId" = '${A.reviewer}'`)).rejects.toThrow(/append-only/);
    await expect(attempt(`"reversedAt" = NULL, "reversedByUserId" = NULL`)).rejects.toThrow(
      /append-only/
    );
    await expect(attempt(`"quantityCanonicalUnits" = 1`)).rejects.toThrow(/append-only/);
    await expect(
      withTenantDb(A.org, (db) =>
        db.$executeRawUnsafe(`DELETE FROM pharmacy_prescription_fills WHERE id = $1`, fill!.id)
      )
    ).rejects.toThrow(/append-only/);
    const [unchanged] = await fillsOf(A, lineId);
    expect(unchanged).toEqual(fill);
  });

  it('refuses a reversal for a sale that is not void, or outside the void that voided it', async () => {
    const lineId = await prescriptionLine(A, 10, 0);
    const sale = await newSale(A);
    const added = await addControlled(A, sale, lineId);
    const [fill] = await fillsOf(A, lineId);
    const reverse = (db: ScopedDb, actor: string) =>
      db.$executeRawUnsafe(
        `UPDATE pharmacy_prescription_fills SET "reversedAt" = now(), "reversedByUserId" = $2 WHERE id = $1`,
        fill!.id,
        actor
      );

    // The sale is still OPEN.
    await expect(withTenantDb(A.org, (db) => reverse(db, A.pharmacist))).rejects.toThrow(
      /append-only/
    );
    expect((await fillsOf(A, lineId))[0]!.reversedAt).toBeNull();
    expect(await remaining(A, lineId)).toBe(0);

    // A reversal needs the fill's own sale line to be on a void sale.
    expect(added.line.id).toBe(fill!.saleLineId);

    // After a real void the release has happened exactly once, and a later attempt by another
    // transaction is refused even though the sale is now void.
    await voidSale(A, sale);
    await expect(withTenantDb(A.org, (db) => reverse(db, A.pharmacist))).rejects.toThrow(
      /append-only/
    );
    expect(await remaining(A, lineId)).toBe(10);
  });

  it('refuses a reversal by anyone but the actor of the VOIDED event, or after the void committed', async () => {
    const lineId = await prescriptionLine(A, 10, 0);
    const sale = await newSale(A);
    await addControlled(A, sale, lineId);
    const [fill] = await fillsOf(A, lineId);
    const reverse = (db: ScopedDb, actor: string) =>
      db.$executeRawUnsafe(
        `UPDATE pharmacy_prescription_fills SET "reversedAt" = now(), "reversedByUserId" = $2 WHERE id = $1`,
        fill!.id,
        actor
      );

    // Void the sale by hand, without the release, to look at the trigger on its own. The status
    // and the VOIDED event are written in one transaction, like the real void.
    const manualVoid = (db: ScopedDb) =>
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE pharmacy_sales SET status = 'VOID' WHERE id = $1`, sale);
        await tx.pharmacySaleEvent.create({
          data: {
            organizationId: A.org,
            branchId: A.branch,
            saleId: sale,
            kind: 'VOIDED',
            actorId: A.pharmacist,
          },
        });
      });

    // Inside the void transaction: another user is refused, the actor of the event is accepted.
    await expect(
      withTenantDb(A.org, async (db) => {
        await manualVoid(db);
        await reverse(db, A.reviewer);
      })
    ).rejects.toThrow(/append-only/);
    expect((await fillsOf(A, lineId))[0]!.reversedAt).toBeNull();

    // The void committed on its own; a later transaction cannot reverse the fill any more.
    await withTenantDb(A.org, (db) => manualVoid(db));
    await expect(withTenantDb(A.org, (db) => reverse(db, A.pharmacist))).rejects.toThrow(
      /append-only/
    );
    expect((await fillsOf(A, lineId))[0]!.reversedAt).toBeNull();
    expect(await remaining(A, lineId)).toBe(0);
  });

  it('keeps tenants apart: one organisation cannot reverse, or be affected by, another', async () => {
    const lineA = await prescriptionLine(A, 10, 0);
    const lineB = await prescriptionLine(B, 10, 0);
    const saleA = await newSale(A);
    const saleB = await newSale(B);
    await addControlled(A, saleA, lineA);
    await addControlled(B, saleB, lineB);
    const [fillB] = await fillsOf(B, lineB);

    // Organisation A cannot see, let alone reverse, organisation B's fill.
    const touched = await withTenantDb(A.org, (db) =>
      db.$executeRawUnsafe(
        `UPDATE pharmacy_prescription_fills SET "reversedAt" = now(), "reversedByUserId" = $2 WHERE id = $1`,
        fillB!.id,
        A.pharmacist
      )
    );
    expect(touched).toBe(0);
    const { reverseSaleFills } = await import('@/lib/pharmacy/rx-prescription-reference');
    await expect(
      withTenantDb(A.org, (db) =>
        reverseSaleFills(
          db,
          { organizationId: A.org, branchId: B.branch, actorId: A.pharmacist },
          saleB
        )
      )
    ).resolves.toBe(0);
    expect((await fillsOf(B, lineB))[0]!.reversedAt).toBeNull();

    // Voiding organisation B's sale releases only B's fill.
    await voidSale(B, saleB);
    expect((await fillsOf(B, lineB))[0]!.reversedAt).not.toBeNull();
    expect((await fillsOf(A, lineA))[0]!.reversedAt).toBeNull();
    expect(await remaining(A, lineA)).toBe(0);
    expect(await remaining(B, lineB)).toBe(10);
  });

  it('keeps a fill that has no sale line valid and unreleased', async () => {
    const lineId = await prescriptionLine(A, 10, 0);
    await withTenantDb(A.org, (db) =>
      db.prescriptionFill.create({
        data: {
          organizationId: A.org,
          branchId: A.branch,
          prescriptionLineId: lineId,
          fillSequence: 1,
          quantityCanonicalUnits: 10,
          dispensedByUserId: A.pharmacist,
          idempotencyKey: `hand-recorded:${key()}`,
        },
      })
    );
    const [fill] = await fillsOf(A, lineId);
    expect(fill).toMatchObject({ saleLineId: null, reversedAt: null });
    expect(await remaining(A, lineId)).toBe(0);
    // With no sale line there is nothing for a void to release, and the trigger refuses a reversal.
    await expect(
      withTenantDb(A.org, (db) =>
        db.$executeRawUnsafe(
          `UPDATE pharmacy_prescription_fills SET "reversedAt" = now(), "reversedByUserId" = $2 WHERE id = $1`,
          fill!.id,
          A.pharmacist
        )
      )
    ).rejects.toThrow(/append-only/);
  });

  it('leaves a reversed fill out of the refill reminders', async () => {
    const { dueWhatsAppRefillCaptures } = await import('@/lib/pharmacy/whatsapp/refill-reminders');
    const { captureRefillReminder } = await import('@/lib/pharmacy/refill-support');
    const lineReversed = await prescriptionLine(A, 10, 0);
    const lineKept = await prescriptionLine(A, 10, 0);
    const saleReversed = await newSale(A);
    const saleKept = await newSale(A);
    await addControlled(A, saleReversed, lineReversed);
    await addControlled(A, saleKept, lineKept);
    const [fillReversed] = await fillsOf(A, lineReversed);
    const [fillKept] = await fillsOf(A, lineKept);

    // Both fills have a WhatsApp reminder waiting, due tomorrow.
    const capture = (fillId: string) =>
      withTenantDb(A.org, async (db) => {
        const consent = await db.patientConsent.findFirstOrThrow({
          where: { patientId: A.patient, purpose: 'REMINDERS' },
        });
        await db.$queryRaw`SELECT set_config('app.current_branch_id', ${A.branch}, true)`;
        return db.pharmacyRefillReminderCapture.create({
          data: {
            organizationId: A.org,
            branchId: A.branch,
            prescriptionFillId: fillId,
            patientId: A.patient,
            channel: 'WHATSAPP',
            consentEventId: consent.id,
            medicineName: 'Tramadol',
            strength: '50 mg',
            dosageForm: 'Capsule',
            directionsEnglish: 'One capsule three times a day',
            directionsUrdu: 'ایک کیپسول دن میں تین بار',
            quantityDispensed: 10,
            dosesPerDay: 3,
            expectedExhaustionAt: new Date(Date.now() + DAY),
            reminderAt: new Date(Date.now() + DAY / 2),
            capturedByUserId: A.pharmacist,
            idempotencyKey: `reminder:${fillId}`,
          },
        });
      });
    const reversedCapture = await capture(fillReversed!.id);
    const keptCapture = await capture(fillKept!.id);
    const due = async () =>
      (await dueWhatsAppRefillCaptures(new Date(), new Date(Date.now() + 3 * DAY), 500))
        .map((row) => row.id)
        .filter((id) => id === reversedCapture.id || id === keptCapture.id);
    expect(await due()).toEqual(expect.arrayContaining([reversedCapture.id, keptCapture.id]));

    await voidSale(A, saleReversed);
    expect(await due()).toEqual([keptCapture.id]);

    // A reversed fill cannot start a new reminder either.
    await expect(
      withTenantDb(A.org, (db) =>
        captureRefillReminder(
          db,
          { organizationId: A.org, branchId: A.branch, actorId: A.pharmacist },
          { fillId: fillReversed!.id, channel: 'WHATSAPP' } as never
        )
      )
    ).rejects.toMatchObject({ reason: 'FILL_NOT_FOUND' });
  });
});
