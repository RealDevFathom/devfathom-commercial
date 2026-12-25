// @vitest-environment node
import pg from 'pg';
import { db as runtime } from '@/lib/db';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';
import { registerRetryCases } from './pharmacy-purchasing.d23.b';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SUPPORT_MAY } from '../fixtures/support-session-mutation-policy';
import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import { pharmacyPurchasingRouter } from '@/server/routers/pharmacy-purchasing';
import {
  calls,
  targets,
  fixture,
  writeCount,
  intercept,
  FUTURE,
  type Name,
  type Right,
} from './pharmacy-purchasing.d23.a';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) vi.stubEnv('DATABASE_URL', process.env.TEST_DATABASE_URL);
});

// Audit delivery and post-commit notifications use independent connections outside the rollback fixture.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/pharmacy/back-in-stock-arrivals', () => ({
  scheduleReceiptArrivalCapture: vi.fn(),
}));

const runtimeUrl = process.env.TEST_DATABASE_URL;
async function checkRoles() {
  const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
  if (!runtimeUrl || !ownerUrl)
    throw new Error('D23 requires a runtime and fixture-owner connection.');
  for (const url of [ownerUrl, runtimeUrl]) {
    assertDisposableRlsDatabase(url);
    expect(new URL(url).pathname).toMatch(/(?:^|[_/-])(test|disposable|e2e|tmp)(?:$|[_-])/i);
  }
  expect(new URL(ownerUrl).host).toBe(new URL(runtimeUrl).host);
  expect(new URL(ownerUrl).pathname).toBe(new URL(runtimeUrl).pathname);
  const sql = `SELECT current_user AS name, rolsuper, rolbypassrls, current_setting('server_version_num')::int / 10000 AS major,
    datdba = r.oid AS owner FROM pg_roles r JOIN pg_database d ON d.datname=current_database() WHERE rolname=current_user`;
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const rows = (await owner.query(sql)).rows;
    const major = rows[0]?.major;
    expect([16, 17]).toContain(major);
    expect(rows).toEqual([
      {
        name: new URL(ownerUrl).username,
        major,
        owner: true,
        rolsuper: false,
        rolbypassrls: false,
      },
    ]);
    expect(await runtime.$queryRawUnsafe(sql)).toEqual([
      {
        name: new URL(runtimeUrl).username,
        major,
        owner: false,
        rolsuper: false,
        rolbypassrls: false,
      },
    ]);
  } finally {
    await owner.end();
  }
}

const procedures = pharmacyPurchasingRouter._def.procedures;
const names = Object.keys(calls(targets('matrix'))) as Name[];
const mutations = names.filter((name) => procedures[name]._def.type === 'mutation');
const gateRights: Record<string, readonly Right[]> = {
  PROCUREMENT: ['pharmacy:procurement'],
  APPROVAL: ['pharmacy:procurement-approve'],
  PROCUREMENT_AND_APPROVAL: ['pharmacy:procurement', 'pharmacy:procurement-approve'],
  PROCUREMENT_AND_FINANCE: ['pharmacy:procurement', 'reports:financial'],
  FINANCIAL_FOLLOW_UP: ['reports:financial'],
};
const missingRights = names.flatMap((name) => {
  const gate =
    PHARMACY_PROCEDURE_GATES['pharmacyPurchasing.' + name]?.gate.match(/^meta (\w+)/)?.[1];
  if (!gate || !gateRights[gate])
    throw new Error('Review the documented purchasing gate for ' + name);
  return gateRights[gate].map((right) => ({ name, right }));
});
const branchMessage = 'Branch is outside your scope.';
const noPermission = 'You do not have permission for this action.';
const absent = targets('d23_absent');
const byId: Name[] = [
  'submitRequisition',
  'recordQuote',
  'compareQuotes',
  'submitPurchaseOrder',
  'approvePurchaseOrder',
  'sendPurchaseOrder',
  'landedCost',
  'receivedAgainstOrder',
];
const related: Name[] = [
  'postGoodsReceipt',
  'reverseGoodsReceipt',
  'resolveReceivingException',
  'decideReceiptDebitNote',
  'createGoodsReceipt',
  'allocateCentralReceipt',
  'createPurchaseOrder',
];
const shared: Name[] = [
  'provisionMyPurchasePin',
  'createSupplier',
  'recordSupplierLicence',
  'verifySupplierLicence',
  'setSupplierAuthorization',
  'suppliers',
  'medicineOptions',
  'resolveScan',
  'officialPriceAlerts',
];
const lists: Name[] = ['workspace', 'requisitions', 'purchaseOrders'];
const branchCalls = names.filter((name) => ![...byId, ...shared, ...lists].includes(name));
async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    expect(['FORBIDDEN', 'NOT_FOUND']).toContain(error.code);
    return { code: error.code, message: error.message };
  }
  throw new Error('Expected a purchasing refusal');
}

describe.skipIf(!runtimeUrl)('D23 purchasing through the tenant caller on PostgreSQL', () => {
  beforeAll(checkRoles);
  afterAll(async () => {
    await runtime.$disconnect();
    vi.unstubAllEnvs();
  });
  registerRetryCases();
  it('accounts for the complete purchasing router', () => {
    expect([...names].sort()).toEqual(Object.keys(procedures).sort());
  });
  it.each(missingRights)('$name refuses a member missing only $right', async ({ name, right }) => {
    await fixture({ omit: [right] }, async ({ caller, db, own }) => {
      const before = await writeCount(db);
      expect(await refusal(calls(own)[name](caller))).toEqual({
        code: 'FORBIDDEN',
        message: noPermission,
      });
      expect(await writeCount(db)).toBe(before);
    });
  });
  it.each(['controlledWitnesses', 'controlledReversalWitnesses', 'officialPriceAlerts'] as const)(
    '%s enforces the additional clinical right',
    async (name) => {
      await fixture(
        { omit: ['pharmacy:safety', 'pharmacy:dispense'] },
        async ({ caller, own, db }) => {
          const before = await writeCount(db);
          const result = calls(own)[name](caller);
          if (name === 'officialPriceAlerts') expect(await result).toEqual([]);
          else expect(await refusal(result)).toEqual({ code: 'FORBIDDEN', message: 'FORBIDDEN' });
          expect(await writeCount(db)).toBe(before);
        }
      );
    }
  );

  for (const boundary of ['foreign', 'unassigned'] as const) {
    it.each(branchCalls)(
      '%s refuses an ' + boundary + ' branch identically to a missing branch',
      async (name) => {
        await fixture({ [boundary]: true }, async ({ caller, db, own, subject }) => {
          const before = await writeCount(db);
          // Hold the shared supplier constant so the ordinary PO reaches its branch check.
          // Keep the source visible when testing the destination branch separately.
          const transfer = name === 'suggestCentralTransfer' || name === 'draftCentralTransfer';
          const input = {
            ...subject,
            supplierId: own.supplierId,
            ...(transfer ? { otherBranchId: own.branchId, locationId: own.locationId } : {}),
            ...(name === 'allocateCentralReceipt' ? { receiptId: own.receiptId } : {}),
          };
          const missing = { ...input, branchId: absent.branchId };
          const denied = await refusal(calls(input)[name](caller));
          expect(denied).toEqual({
            code: 'FORBIDDEN',
            message: name === 'centralDemand' ? 'FORBIDDEN' : branchMessage,
          });
          expect(await refusal(calls(missing)[name](caller))).toEqual(denied);
          if (transfer) {
            // Also exercise the destination check with an assigned source.
            for (const destination of [subject, absent]) {
              const target = {
                ...own,
                otherBranchId: destination.branchId,
                locationId: destination.locationId,
              };
              expect(await refusal(calls(target)[name](caller))).toEqual(denied);
            }
          }
          expect(await writeCount(db)).toBe(before);
        });
      }
    );
  }

  it.each([
    ...byId,
    'recordSupplierLicence',
    'verifySupplierLicence',
    'setSupplierAuthorization',
  ] as const)('%s gives the same refusal for foreign and absent records', async (name) => {
    await fixture({ foreign: true }, async ({ caller, db, subject, own }) => {
      const before = await writeCount(db);
      const input = name === 'recordQuote' ? { ...subject, supplierId: own.supplierId } : subject;
      const missing = name === 'recordQuote' ? { ...absent, supplierId: own.supplierId } : absent;
      const error = await refusal(calls(input)[name](caller));
      expect(await refusal(calls(missing)[name](caller))).toEqual(error);
      expect(await writeCount(db)).toBe(before);
    });
  });

  it.each([...byId, ...related])(
    '%s gives the same code and message for hidden and absent records',
    async (name) => {
      await fixture({ unassigned: true }, async ({ caller, db, own, subject, actorId }) => {
        if (name === 'allocateCentralReceipt') {
          // Grant central purchasing without assigning the hidden source branch.
          await db.pharmacyCentralPurchasingAccess.create({
            data: { userId: actorId, grantedById: actorId, branchId: null },
          });
        }
        if (name === 'decideReceiptDebitNote') {
          await db.pharmacyReceiptDebitNote.create({
            data: {
              id: subject.receiptDebitNoteId,
              goodsReceiptId: subject.receiptId,
              branchId: subject.branchId,
              supplierId: subject.supplierId,
              totalMinor: 100,
            },
          });
        }
        if (name === 'resolveReceivingException') {
          const line = await db.pharmacyGoodsReceiptLine.create({
            data: {
              goodsReceiptId: subject.receiptId,
              branchId: subject.branchId,
              lineNumber: 1,
              medicineId: subject.medicineId,
              packLevelId: subject.packId,
              stockLocationId: subject.locationId,
              batchNumber: 'D23-HIDDEN',
              printedExpiry: FUTURE,
              expiryPrecision: 'DAY',
              printedMrpMinor: 1000,
              canonicalUnitsPerPack: 1,
              receivedPacks: 1,
              receivedCanonicalUnits: 1,
              acceptedCanonicalUnits: 1,
              invoicedPricePerPackMinor: 500,
              unitCostMinor: 500,
            },
          });
          await db.pharmacyReceivingException.create({
            data: {
              id: subject.exceptionId,
              branchId: subject.branchId,
              goodsReceiptId: subject.receiptId,
              goodsReceiptLineId: line.id,
              kind: 'DAMAGE',
              detail: 'D23 fixture',
            },
          });
        }
        const run = (target: typeof subject) =>
          name === 'createPurchaseOrder'
            ? caller.createPurchaseOrder({
                branchId: own.branchId,
                requisitionId: target.reqId,
                supplierId: own.supplierId,
                reference: 'D23-RELATED',
                lines: [
                  {
                    medicineId: own.medicineId,
                    packLevelId: own.packId,
                    orderedPacks: 1,
                    canonicalUnitsPerPack: 1,
                    listPricePerPackMinor: 100,
                  },
                ],
              })
            : calls({ ...target, branchId: own.branchId, supplierId: own.supplierId })[name](
                caller
              );
        const before = await writeCount(db);
        const missing = await refusal(run(absent));
        expect(missing.code).toBe('NOT_FOUND');
        expect(await refusal(run(subject))).toEqual(missing);
        expect(await writeCount(db)).toBe(before);
      });
    }
  );

  it('limits branch-owned lists to assigned rows and isolates all workspace data by tenant', async () => {
    for (const options of [{ foreign: true }, { unassigned: true }])
      await fixture(options, async ({ caller, own, subject, db }) => {
        const before = await writeCount(db);
        expect((await caller.requisitions()).map((row) => row.id)).toEqual([own.reqId]);
        expect((await caller.purchaseOrders()).map((row) => row.id)).toEqual([own.orderId]);
        if (options.foreign) {
          const workspace = await caller.workspace();
          expect(workspace.branches.map((row) => row.id)).toEqual([own.branchId]);
          expect(workspace.reachableBranchIds).toEqual([own.branchId]);
          expect(JSON.stringify(workspace)).not.toContain(subject.branchId);
          expect(workspace.stockLocations.map((row) => row.id)).toEqual([own.locationId]);
          expect(workspace.medicines.map((row) => row.id)).toEqual([own.medicineId]);
          expect(workspace.suppliers.map((row) => row.id)).toEqual([own.supplierId]);
        }
        expect(await writeCount(db)).toBe(before);
      });
  });

  it('keeps supplier and catalogue records tenant-wide and PIN provisioning personal', async () => {
    for (const options of [{ foreign: true }, { unassigned: true }])
      await fixture(options, async ({ caller, own, subject, organizationId, db, actorId }) => {
        expect((await caller.suppliers()).map((row) => row.id).sort()).toEqual(
          (options.foreign ? [own.supplierId] : [own.supplierId, subject.supplierId]).sort()
        );
        const matched = await caller.medicineOptions({ term: subject.medicineId.toUpperCase() });
        const exact = await caller.medicineOptions({ ids: [subject.medicineId] });
        expect(matched).toEqual(exact);
        expect(exact.medicines.map((row) => row.id)).toEqual(
          options.foreign ? [] : [subject.medicineId]
        );
        const scan = await caller.resolveScan({ term: subject.medicineId });
        expect(scan.kind).toBe(options.foreign ? 'unresolved' : 'medicine');
        const alerts = await caller.officialPriceAlerts({ medicineIds: [subject.medicineId] });
        expect(alerts.map((row) => row.medicineId)).toEqual(
          options.foreign ? [] : [subject.medicineId]
        );
        const created = await calls(own).createSupplier(caller);
        expect(created.organizationId).toBe(organizationId);
        const pin = await calls(own).provisionMyPurchasePin(caller);
        expect(
          await db.restaurantStaffProfile.findFirstOrThrow({
            where: { id: pin.staffProfileId },
            select: { organizationId: true, userId: true },
          })
        ).toEqual({ organizationId, userId: actorId });
        if (options.unassigned) {
          const filed = await calls(subject).recordSupplierLicence(caller);
          expect(filed).toMatchObject({
            supplierId: subject.supplierId,
            organizationId,
            recordedByUserId: actorId,
          });
          expect(await calls(subject).verifySupplierLicence(caller)).toMatchObject({
            supersedesId: subject.licenceId,
            organizationId,
          });
          expect(await calls(subject).setSupplierAuthorization(caller)).toMatchObject({
            id: subject.supplierId,
            organizationId,
            authorized: true,
          });
        }
      });
  }, 30_000);

  it('refuses support PIN provisioning before writing', async () => {
    await fixture({ support: true }, async ({ caller, own, db }) => {
      const before = await writeCount(db);
      expect(await refusal(calls(own).provisionMyPurchasePin(caller))).toEqual({
        code: 'FORBIDDEN',
        message: SUPPORT_SESSION_REFUSED_MESSAGE,
      });
      expect(await writeCount(db)).toBe(before);
    });
  });
  describe('workspace branch projections', () => {
    let branchIds: string[], locationIds: string[], allowedBranch: string, allowedLocation: string;
    beforeAll(async () => {
      await fixture({ unassigned: true }, async ({ caller, own, subject, db }) => {
        const before = await writeCount(db);
        const workspace = await caller.workspace();
        allowedBranch = own.branchId;
        allowedLocation = own.locationId;
        expect(workspace.reachableBranchIds).toEqual([allowedBranch]);
        expect(JSON.stringify(workspace)).not.toContain(subject.branchId);
        expect(await writeCount(db)).toBe(before);
        branchIds = workspace.branches.map((row) => row.id);
        locationIds = workspace.stockLocations.map((row) => row.id);
      });
    });
    it('returns only assigned branches', () => expect(branchIds).toEqual([allowedBranch]));
    it('returns only stock locations in assigned branches', () =>
      expect(locationIds).toEqual([allowedLocation]));
  });
  describe('supplier credit allocation', () => {
    let lookup: unknown, scope: { organizationId: string; branchId: string };
    beforeAll(async () => {
      await fixture({}, async ({ db, own, organizationId, callerWith }) => {
        scope = { organizationId, branchId: own.branchId };
        // Stop at the lookup. No credit from another branch is read or allocated.
        const scoped = intercept(db, 'pharmacySupplierCredit', 'findFirst', (args) => {
          lookup = args;
          return null;
        });
        expect(await refusal(calls(own).allocateSupplierCredit(callerWith(scoped)))).toEqual({
          code: 'NOT_FOUND',
          message: 'NOT_FOUND',
        });
      });
    });
    it('scopes the credit to the authorized branch', () =>
      expect(lookup).toMatchObject({ where: scope }));
  });
  describe('support sessions', () => {
    const results = new Map<Name, Awaited<ReturnType<typeof refusal>>>();
    beforeAll(async () => {
      await fixture({ support: true }, async ({ db, own, callerWith }) => {
        // An unmarked procedure stops at the first live-member lookup, before the resolver can run.
        const guarded = callerWith(intercept(db, 'user', 'findUnique', () => null));
        const start = await writeCount(db);
        for (const name of mutations) results.set(name, await refusal(calls(own)[name](guarded)));
        expect(await writeCount(db)).toBe(start);
      });
    });
    for (const name of mutations) {
      if (name === 'provisionMyPurchasePin') continue;
      it(name + ' requires an active member even during permitted support', () => {
        expect(SUPPORT_MAY.pharmacyPurchasing?.split(' ')).toContain(name);
        expect(results.get(name)).toEqual({
          code: 'FORBIDDEN',
          message: noPermission,
        });
      });
    }
  });
});
