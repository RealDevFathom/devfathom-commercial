// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ ok: true, retryAfter: 0, remaining: 20 }),
}));

const tag = 'd18-' + randomUUID();
const home = `${tag}-home`;
const other = `${tag}-other`;
const receivingBranch = `${tag}-recv`;
const alternateBranch = `${tag}-alt`;
const otherBranch = `${tag}-ext`;
const receiver = `${tag}-receiver`;
const unassigned = `${tag}-unassigned`;
const noProcurement = `${tag}-cashier`;
const outsider = `${tag}-outsider`;
const at = new Date('2026-01-01T00:00:00.000Z');

async function seedOrganization(db: ScopedDb, organizationId: string) {
  await db.organization.create({
    data: {
      id: organizationId,
      slug: organizationId,
      legalName: 'Fixture',
      displayName: 'Fixture',
      vertical: 'PHARMACY',
    },
  });
  await db.organizationDepartment.create({
    data: { organizationId, key: 'pharmacy-fixture', name: 'Fixture department' },
  });
}

async function seedBranch(db: ScopedDb, organizationId: string, id: string, code: string) {
  await db.pharmacyBranch.create({
    data: {
      id,
      organizationId,
      code,
      name: 'Fixture branch',
      addressLine: 'Synthetic location',
      city: 'Fixture city',
      provinceCode: 'PB',
    },
  });
}

async function seedActor(
  db: ScopedDb,
  organizationId: string,
  id: string,
  branchId: string,
  capability: string
) {
  const role = await db.organizationRole.create({
    data: {
      organizationId,
      key: id,
      name: 'Fixture role',
      permissions: { create: { organizationId, capability, effect: 'ALLOW' } },
    },
  });
  await db.user.create({
    data: {
      id,
      organizationId,
      organizationRoleId: role.id,
      name: 'Fixture operator',
      email: `${id}@example.test`,
      department: 'pharmacy-fixture',
      title: 'Fixture operator',
    },
  });
  await db.pharmacyBranchAssignment.create({ data: { organizationId, userId: id, branchId } });
}

async function seedOrder(db: ScopedDb) {
  const medicine = await db.medicine.create({
    data: {
      organizationId: home,
      productName: `Synthetic pack ${tag}`,
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      presentations: { create: { organizationId: home, presentation: '10 per strip' } },
    },
    include: { presentations: true },
  });
  const packLevel = await db.packLevel.create({
    data: {
      organizationId: home,
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: tag,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: at,
    },
  });
  const supplier = await db.pharmacySupplier.create({
    data: {
      organizationId: home,
      name: 'Fixture supplier',
      authorized: true,
      licences: {
        create: {
          licenceType: 'DRUG_SALE',
          licenceNumber: tag,
          issuingAuthority: 'Fixture authority',
          issuedAt: at,
          expiresAt: new Date('2099-01-01T00:00:00.000Z'),
          verifiedAt: at,
        },
      },
    },
  });
  const order = await db.pharmacyPurchaseOrder.create({
    data: {
      organizationId: home,
      branchId: receivingBranch,
      reference: tag,
      supplierId: supplier.id,
      createdByUserId: receiver,
      lines: {
        create: {
          lineNumber: 1,
          medicineId: medicine.id,
          packLevelId: packLevel.id,
          orderedPacks: 10,
          canonicalUnitsPerPack: 10,
          orderedCanonicalUnits: 100,
          listPricePerPackMinor: 10_000,
        },
      },
    },
    include: { lines: true },
  });
  for (const data of [
    { status: 'SUBMITTED', submittedAt: at },
    { status: 'APPROVED', approvedAt: at, approvedByUserId: unassigned },
    { status: 'SENT', sentAt: at },
  ] as const) {
    await db.pharmacyPurchaseOrder.update({ where: { id: order.id }, data });
  }
  const bytes = await sharp({
    create: { width: 64, height: 32, channels: 3, background: 'white' },
  })
    .png()
    .toBuffer();
  return {
    branchId: receivingBranch,
    purchaseOrderId: order.id,
    purchaseOrderLineId: order.lines[0]!.id,
    photo: { contentType: 'image/png' as const, dataBase64: bytes.toString('base64') },
  };
}

async function domainSnapshot(db: ScopedDb, organizationId: string) {
  const where = { organizationId };
  return {
    orders: await db.pharmacyPurchaseOrder.findMany({ where, include: { lines: true } }),
    goodsReceipts: await db.pharmacyGoodsReceipt.findMany({ where, include: { lines: true } }),
    inventoryLots: await db.pharmacyInventoryLot.findMany({ where }),
    stockMovements: await db.pharmacyStockMovement.findMany({ where }),
    prices: await db.pharmacyPackPrice.findMany({ where }),
  };
}

function context(db: ScopedDb, organizationId: string, id: string, support = false): TRPCContext {
  return {
    db,
    entitlements: {
      organizationId,
      enabledModules: ['pharmacy-procurement'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: '2099-01-01T00:00:00.000Z',
      user: {
        id,
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        organizationId,
        organizationSlug: organizationId,
        organizationStatus: 'ONBOARDING',
        name: 'Fixture operator',
        email: `${id}@example.test`,
        department: 'pharmacy-fixture',
        title: 'Fixture operator',
        ...(support && {
          isSupportSession: true,
          supportSessionId: `${tag}-support`,
          platformUserId: `${tag}-operator`,
        }),
      },
    },
    organization: null,
    support: support
      ? {
          supportSessionId: `${tag}-support`,
          platformUserId: `${tag}-operator`,
          tenantUserId: id,
          tenantUserRole: 'EMPLOYEE',
          organizationId,
          expiresAt: new Date('2099-01-01T00:00:00.000Z'),
          reason: 'Fixture support session',
        }
      : null,
    requestMeta: { ip: null, userAgent: null },
    // Keep even append-only audit rows in the outer rollback transaction.
    audit: { db, detail: {} },
  };
}

async function refusal<T>(request: Promise<T>) {
  try {
    await request;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
  throw new Error('Expected a refusal, not a proposal');
}

function fenceProtectedLine(db: ScopedDb) {
  // Only the protected order-line lookup is stubbed. No other-branch or
  // support-session call can load an order line or reach the OCR seam.
  const lookup = vi.fn(async () => null);
  const fenced = new Proxy(db, {
    get(target, property, receiver) {
      if (property === 'pharmacyPurchaseOrderLine') {
        return { findFirst: lookup };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { fenced, lookup };
}

type Refusal = Awaited<ReturnType<typeof refusal>>;
type Domain = Awaited<ReturnType<typeof domainSnapshot>>;

describeDb('D18 pharmacyPackLabel.read against PostgreSQL', () => {
  let client: ScopedDb | undefined;
  let crossBusiness: { real: Refusal; missing: Refusal; before: Domain[]; after: Domain[] };
  let branch: { real: Refusal; missing: Refusal; lookups: number };
  let capability: { real: Refusal; missing: Refusal };
  let support: { real: Refusal; missing: Refusal; lookups: number };
  let retry: {
    before: Domain;
    afterFirst: Domain;
    afterSecond: Domain;
    first: unknown;
    second: unknown;
    ocrCalls: number;
    audits: [number, number];
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    const { db } = await import('@/lib/db');
    client = db;
    const { withTenantDb, withOrganizationDefaults } = await import('@/lib/tenancy/scoped-db');
    const { router } = await import('@/server/trpc');
    const { packLabelAdapterSeam, pharmacyPackLabelRouter } =
      await import('@/server/routers/pharmacy-pack-label');
    const { createFixturePackLabelOcrAdapter } = await import('@/lib/pharmacy/pack-label-ocr');
    const adapter = createFixturePackLabelOcrAdapter();
    const extract = vi.fn(adapter.extract);
    const seam = vi.spyOn(packLabelAdapterSeam, 'resolve').mockReturnValue({ ...adapter, extract });
    const caller = router({ pharmacyPackLabel: pharmacyPackLabelRouter });
    const rollback = new Error('D18 roll back all synthetic rows');

    try {
      await withTenantDb(
        home,
        async (db) => {
          const [roles] = await db.$queryRaw<
            {
              pg16: boolean;
              runtimeRestricted: boolean;
              ownerRestricted: boolean;
              runtimeIsOwner: boolean;
            }[]
          >`
          SELECT current_setting('server_version_num')::int / 10000 = 16 AS pg16,
            NOT (runtime.rolsuper OR runtime.rolbypassrls) AS "runtimeRestricted",
            NOT (owner.rolsuper OR owner.rolbypassrls) AS "ownerRestricted",
            pg_has_role(current_user, owner.oid, 'MEMBER') AS "runtimeIsOwner"
          FROM pg_database AS database
          JOIN pg_roles AS owner ON owner.oid = database.datdba
          JOIN pg_roles AS runtime ON runtime.rolname = current_user
          WHERE database.datname = current_database()
        `;
          expect(roles).toEqual({
            pg16: true,
            runtimeRestricted: true,
            ownerRestricted: true,
            runtimeIsOwner: false,
          });

          await seedOrganization(db, home);
          await seedBranch(db, home, receivingBranch, 'RECV');
          await seedBranch(db, home, alternateBranch, 'ALT');
          await seedActor(db, home, receiver, receivingBranch, 'pharmacy:procurement');
          await seedActor(db, home, unassigned, alternateBranch, 'pharmacy:procurement');
          await seedActor(db, home, noProcurement, receivingBranch, 'pharmacy:orders');
          const input = await seedOrder(db);
          const missing = {
            ...input,
            purchaseOrderId: `${tag}-missing-order`,
            purchaseOrderLineId: `${tag}-missing-line`,
          };

          const readAs = async (
            organizationId: string,
            userId: string,
            request: typeof input,
            procedureDb = db,
            isSupport = false
          ) => {
            await db.$queryRaw`SELECT set_config('app.current_user_id', ${userId}, true)`;
            const ctx = context(db, organizationId, userId, isSupport);
            return caller.createCaller({ ...ctx, db: procedureDb }).pharmacyPackLabel.read(request);
          };
          const snapshots = async () => [
            await domainSnapshot(db, home),
            await withOrganizationDefaults(db, other, (scope) => domainSnapshot(scope, other)),
          ];

          await withOrganizationDefaults(db, other, async (scope) => {
            await seedOrganization(scope, other);
            await seedBranch(scope, other, otherBranch, 'OTHER');
            await seedActor(scope, other, outsider, otherBranch, 'pharmacy:procurement');
          });
          const before = await snapshots();
          const foreign = await withOrganizationDefaults(db, other, async (scope) => {
            // Hold the branch constant so only the order's actual existence changes.
            // The older router DB suite already checks the basic cross-tenant NOT_FOUND.
            const real = await refusal(readAs(other, outsider, input, scope));
            const absent = await refusal(readAs(other, outsider, missing, scope));
            return { real, missing: absent };
          });
          crossBusiness = { ...foreign, before, after: await snapshots() };

          const branchFence = fenceProtectedLine(db);
          branch = {
            real: await refusal(readAs(home, unassigned, input, branchFence.fenced)),
            missing: await refusal(readAs(home, unassigned, missing, branchFence.fenced)),
            lookups: branchFence.lookup.mock.calls.length,
          };

          capability = {
            real: await refusal(readAs(home, noProcurement, input)),
            missing: await refusal(readAs(home, noProcurement, missing)),
          };

          const supportFence = fenceProtectedLine(db);
          support = {
            real: await refusal(readAs(home, receiver, input, supportFence.fenced, true)),
            missing: await refusal(readAs(home, receiver, missing, supportFence.fenced, true)),
            lookups: supportFence.lookup.mock.calls.length,
          };
          // No refusal reached the provider seam. Only the authorised control and replay do.
          expect(extract).not.toHaveBeenCalled();

          const successfulAudits = () =>
            db.auditLog.count({
              where: {
                organizationId: home,
                targetId: input.purchaseOrderLineId,
                action: 'pack_label.read',
                outcome: 'SUCCESS',
              },
            });
          const retryBefore = await domainSnapshot(db, home);
          const first = await readAs(home, receiver, input);
          const afterFirst = await domainSnapshot(db, home);
          const firstAuditCount = await successfulAudits();
          const second = await readAs(home, receiver, input);
          retry = {
            first,
            second,
            before: retryBefore,
            afterFirst,
            afterSecond: await domainSnapshot(db, home),
            ocrCalls: extract.mock.calls.length,
            audits: [firstAuditCount, await successfulAudits()],
          };
          throw rollback;
        },
        { skipDrain: true }
      );
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      seam.mockRestore();
    }
  }, 60_000);

  afterAll(async () => {
    await client?.$disconnect();
  });

  it('makes a foreign order indistinguishable from an absent order and changes neither workspace', () => {
    expect(crossBusiness.real).toEqual(crossBusiness.missing);
    expect(crossBusiness.real.code).toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
    expect(crossBusiness.after).toEqual(crossBusiness.before);
  });

  it('returns indistinguishable refusals when an unassigned branch’s line cannot be read', () => {
    expect(branch.real).toEqual(branch.missing);
    expect(branch.real.code).toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
  });

  it('refuses an unassigned receiver before consulting either order line', () => {
    expect(branch.lookups).toBe(0);
  });

  it('refuses a member assigned to the branch without pharmacy:procurement', () => {
    expect(capability.real).toEqual(capability.missing);
    expect(capability.real).toEqual({
      code: 'FORBIDDEN',
      message: 'You do not have permission for this action.',
    });
  });

  it('returns the same fenced refusal for support regardless of whether the line exists', () => {
    expect(support.real).toEqual(support.missing);
    expect(support.real.code).toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
  });

  // Intended: support may run pharmacyPackLabel.read (tests/fixtures/support-session-mutation-policy.ts:271).
  it('lets a support session reach the receiving-data lookup', () => {
    const notOpen = {
      code: 'NOT_FOUND',
      message: 'That order line is not open for receiving at this branch. Reload the page.',
    };
    expect(support).toEqual({ real: notOpen, missing: notOpen, lookups: 2 });
  });

  it('returns the same proposal on retry without changing orders, receipts, stock, or prices', () => {
    expect(retry.first).toMatchObject({ status: 'PROPOSED' });
    expect(retry.second).toEqual(retry.first);
    expect(retry.afterFirst).toEqual(retry.before);
    expect(retry.afterSecond).toEqual(retry.afterFirst);
  });

  // An identical replay repeats the OCR operation and appends another success audit.
  it.fails('performs OCR and records the successful read only once for an identical retry', () => {
    expect(retry).toMatchObject({ ocrCalls: 1, audits: [1, 1] });
  });
});
