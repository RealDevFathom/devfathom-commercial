import { randomUUID } from 'node:crypto';
import { hashSync } from 'bcryptjs';
import { expect } from 'vitest';
import { withOrganizationDefaults, withPlatformDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacyPurchasingRouter } from '@/server/routers/pharmacy-purchasing';
import { router, type TRPCContext } from '@/server/trpc';

export type Caller = ReturnType<typeof pharmacyPurchasingRouter.createCaller>;
export type Name = keyof Caller;
export const PAST = new Date('2025-01-01T00:00:00Z');
export const FUTURE = new Date('2099-01-01T00:00:00Z');

export function targets(prefix: string) {
  return {
    branchId: prefix + '_branch',
    otherBranchId: prefix + '_other',
    receiptId: prefix + '_receipt',
    exceptionId: prefix + '_exception',
    receiptDebitNoteId: prefix + '_receipt_note',
    orderId: prefix + '_order',
    locationId: prefix + '_location',
    reqId: prefix + '_req',
    lineId: prefix + '_line',
    returnId: prefix + '_return',
    licenceId: prefix + '_licence',
    medicineId: prefix + '_item',
    packId: prefix + '_pack',
    supplierId: prefix + '_supplier',
  };
}
export function calls(ids: ReturnType<typeof targets>) {
  const transfer = {
    fromBranchId: ids.branchId,
    toBranchId: ids.otherBranchId,
    destinationStockLocationId: ids.locationId,
    medicineId: ids.medicineId,
    windowDays: 14,
    policy: {
      shortageCoverDays: 3,
      targetCoverDays: 7,
      surplusReserveDays: 10,
      minimumShelfLifeDays: 2,
    },
  };
  const receiptLine = {
    medicineId: ids.medicineId,
    packLevelId: ids.packId,
    batchNumber: 'B1',
    printedExpiry: FUTURE,
    expiryPrecision: 'DAY' as const,
    printedMrpMinor: 1_000,
    canonicalUnitsPerPack: 1,
    receivedPacks: 1,
    invoicedPricePerPackMinor: 500,
    stockLocationId: ids.locationId,
  };

  return {
    provisionMyPurchasePin: (c: Caller) =>
      c.provisionMyPurchasePin({ pin: '4821', currentPassword: 'D23 fixture password' }),
    createSupplier: (c: Caller) => c.createSupplier({ name: 'D23 new supplier' }),
    recordSupplierLicence: (c: Caller) =>
      c.recordSupplierLicence({
        supplierId: ids.supplierId,
        licenceType: 'DSL',
        licenceNumber: 'DSL-1',
        issuingAuthority: 'Fixture authority',
        issuedAt: PAST,
        expiresAt: FUTURE,
      }),
    verifySupplierLicence: (c: Caller) => c.verifySupplierLicence({ licenceId: ids.licenceId }),
    setSupplierAuthorization: (c: Caller) =>
      c.setSupplierAuthorization({ supplierId: ids.supplierId, authorized: true }),
    createRequisition: (c: Caller) =>
      c.createRequisition({
        reference: 'REQ-1',
        branchId: ids.branchId,
        lines: [
          {
            medicineId: ids.medicineId,
            packLevelId: ids.packId,
            quantityPacks: 1,
            canonicalUnitsPerPack: 1,
          },
        ],
      }),
    submitRequisition: (c: Caller) => c.submitRequisition({ requisitionId: ids.reqId }),
    recordQuote: (c: Caller) =>
      c.recordQuote({
        requisitionId: ids.reqId,
        supplierId: ids.supplierId,
        quotedAt: PAST,
        validUntil: FUTURE,
        lines: [
          {
            requisitionLineId: ids.lineId,
            pricePerPackMinor: 100,
            forecastSellThroughPacks: 1,
            canonicalUnitsPerPack: 1,
          },
        ],
      }),
    compareQuotes: (c: Caller) => c.compareQuotes({ requisitionLineId: ids.lineId }),
    createPurchaseOrder: (c: Caller) =>
      c.createPurchaseOrder({
        reference: 'PO-1',
        supplierId: ids.supplierId,
        branchId: ids.branchId,
        lines: [
          {
            medicineId: ids.medicineId,
            packLevelId: ids.packId,
            orderedPacks: 1,
            canonicalUnitsPerPack: 1,
            listPricePerPackMinor: 100,
          },
        ],
      }),
    submitPurchaseOrder: (c: Caller) => c.submitPurchaseOrder({ purchaseOrderId: ids.orderId }),
    approvePurchaseOrder: (c: Caller) =>
      c.approvePurchaseOrder({ purchaseOrderId: ids.orderId, decision: 'APPROVED', pin: '1234' }),
    sendPurchaseOrder: (c: Caller) => c.sendPurchaseOrder({ purchaseOrderId: ids.orderId }),
    landedCost: (c: Caller) => c.landedCost({ purchaseOrderId: ids.orderId }),
    createGoodsReceipt: (c: Caller) =>
      c.createGoodsReceipt({
        reference: 'GR-1',
        branchId: ids.branchId,
        supplierId: ids.supplierId,
        purchaseOrderId: ids.orderId,
        supplierInvoiceRef: 'INV-1',
        supplierInvoiceDate: PAST,
        warrantyEvidenceRef: 'WAR-1',
        receivedAt: PAST,
        lines: [receiptLine],
      }),
    postGoodsReceipt: (c: Caller) =>
      c.postGoodsReceipt({ branchId: ids.branchId, goodsReceiptId: ids.receiptId }),
    controlledWitnesses: (c: Caller) =>
      c.controlledWitnesses({ branchId: ids.branchId, goodsReceiptId: ids.receiptId }),
    controlledReversalWitnesses: (c: Caller) =>
      c.controlledReversalWitnesses({ branchId: ids.branchId, goodsReceiptId: ids.receiptId }),
    reverseGoodsReceipt: (c: Caller) =>
      c.reverseGoodsReceipt({
        branchId: ids.branchId,
        goodsReceiptId: ids.receiptId,
        reason: 'Wrong',
      }),
    receivingExceptions: (c: Caller) => c.receivingExceptions({ branchId: ids.branchId }),
    resolveReceivingException: (c: Caller) =>
      c.resolveReceivingException({
        branchId: ids.branchId,
        receivingExceptionId: ids.exceptionId,
        resolutionNote: 'Checked',
      }),
    receiptDebitNotes: (c: Caller) => c.receiptDebitNotes({ branchId: ids.branchId }),
    decideReceiptDebitNote: (c: Caller) =>
      c.decideReceiptDebitNote({
        branchId: ids.branchId,
        debitNoteId: ids.receiptDebitNoteId,
        decision: 'CONFIRMED',
      }),
    createPurchaseReturn: (c: Caller) =>
      c.createPurchaseReturn({
        branchId: ids.branchId,
        supplierId: ids.supplierId,
        kind: 'PURCHASE_RETURN',
        reference: 'RET-1',
        lines: [
          {
            inventoryLotId: 'lot_a',
            stockLocationId: ids.locationId,
            quantityUnits: 1,
            reason: 'Damaged',
            returnWindowEndsAt: FUTURE,
            expectedCreditMinor: 100,
          },
        ],
      }),
    submitPurchaseReturn: (c: Caller) =>
      c.submitPurchaseReturn({ branchId: ids.branchId, purchaseReturnId: ids.returnId }),
    dispatchPurchaseReturn: (c: Caller) =>
      c.dispatchPurchaseReturn({
        branchId: ids.branchId,
        purchaseReturnId: ids.returnId,
        idempotencyKey: 'dispatch-1',
      }),
    issueDebitNote: (c: Caller) =>
      c.issueDebitNote({
        branchId: ids.branchId,
        purchaseReturnId: ids.returnId,
        reference: 'DN-1',
      }),
    recordSupplierCredit: (c: Caller) =>
      c.recordSupplierCredit({
        branchId: ids.branchId,
        supplierId: ids.supplierId,
        reference: 'CR-1',
        amountMinor: 100,
        receivedAt: PAST,
      }),
    allocateSupplierCredit: (c: Caller) =>
      c.allocateSupplierCredit({
        branchId: ids.branchId,
        supplierCreditId: 'credit_a',
        debitNoteId: 'dn_a',
        amountMinor: 100,
      }),
    debitNotePositions: (c: Caller) => c.debitNotePositions({ branchId: ids.branchId }),
    medicineOptions: (c: Caller) => c.medicineOptions({ ids: [ids.medicineId] }),
    workspace: (c: Caller) => c.workspace(),
    suppliers: (c: Caller) => c.suppliers(),
    requisitions: (c: Caller) => c.requisitions(),
    purchaseOrders: (c: Caller) => c.purchaseOrders(),
    receivedAgainstOrder: (c: Caller) => c.receivedAgainstOrder({ purchaseOrderId: ids.orderId }),
    officialPriceAlerts: (c: Caller) => c.officialPriceAlerts({ medicineIds: [ids.medicineId] }),
    goodsReceipts: (c: Caller) => c.goodsReceipts({ branchId: ids.branchId }),
    receivingExceptionQueue: (c: Caller) => c.receivingExceptionQueue({ branchId: ids.branchId }),
    lotsFromReceipt: (c: Caller) =>
      c.lotsFromReceipt({ branchId: ids.branchId, goodsReceiptId: ids.receiptId }),
    legacySupplierDispatches: (c: Caller) => c.legacySupplierDispatches({ branchId: ids.branchId }),
    purchaseReturns: (c: Caller) => c.purchaseReturns({ branchId: ids.branchId }),
    returnableLots: (c: Caller) => c.returnableLots({ branchId: ids.branchId }),
    resolveScan: (c: Caller) => c.resolveScan({ term: ids.medicineId }),
    authenticatePack: (c: Caller) =>
      c.authenticatePack({ branchId: ids.branchId, payload: '(01)09506000134352(21)D23S1' }),
    supplierCredits: (c: Caller) => c.supplierCredits({ branchId: ids.branchId }),
    centralDemand: (c: Caller) => c.centralDemand({ branchId: ids.branchId }),
    reorderDrafts: (c: Caller) => c.reorderDrafts({ branchId: ids.branchId }),
    createCentralPurchaseOrder: (c: Caller) =>
      c.createCentralPurchaseOrder({
        reference: 'CPO-1',
        supplierId: ids.supplierId,
        receivingBranchId: ids.branchId,
        lines: [
          {
            medicineId: ids.medicineId,
            packLevelId: ids.packId,
            orderedPacks: 1,
            canonicalUnitsPerPack: 1,
            listPricePerPackMinor: 100,
          },
        ],
      }),
    suggestCentralTransfer: (c: Caller) => c.suggestCentralTransfer(transfer),
    draftCentralTransfer: (c: Caller) =>
      c.draftCentralTransfer({ ...transfer, fingerprint: 'a'.repeat(64) }),
    allocateCentralReceipt: (c: Caller) =>
      c.allocateCentralReceipt({
        goodsReceiptId: ids.receiptId,
        allocations: [
          {
            goodsReceiptLineId: 'grline_a',
            destinationBranchId: ids.branchId,
            destinationStockLocationId: ids.locationId,
            quantityUnits: 1,
          },
        ],
      }),
    lostDemandAdvice: (c: Caller) => c.lostDemandAdvice({ branchId: ids.branchId }),
    lostDemandTriggerSettings: (c: Caller) =>
      c.lostDemandTriggerSettings({ branchId: ids.branchId }),
    setLostDemandTriggerSettings: (c: Caller) =>
      c.setLostDemandTriggerSettings({
        branchId: ids.branchId,
        settings: {
          requestCountThreshold: 3,
          requestWindowDays: 7,
          estimatedLossThresholdMinor: 1_000_000,
          lossWindowDays: 30,
          walkOutRateThresholdBps: 1_000,
          forecastWindowDays: 30,
          safetyStockDays: 7,
          defaultLeadTimeDays: 3,
        },
      }),
    ignoreLostDemandAdvice: (c: Caller) =>
      c.ignoreLostDemandAdvice({ branchId: ids.branchId, demandKey: ids.medicineId }),
    requestLostDemandTransfer: (c: Caller) =>
      c.requestLostDemandTransfer({
        branchId: ids.branchId,
        demandKey: ids.medicineId,
        fromBranchId: ids.otherBranchId,
      }),
  } satisfies Record<keyof Caller, (c: Caller) => Promise<unknown>>;
}

const root = router({ pharmacyPurchasing: pharmacyPurchasingRouter });
const rights = [
  'pharmacy:procurement',
  'pharmacy:procurement-approve',
  'reports:financial',
  'pharmacy:safety',
  'pharmacy:dispense',
] as const;
export type Right = (typeof rights)[number];
const fixturePassword = hashSync('D23 fixture password', 4);

type Records = ReturnType<typeof targets>;
export type Fixture = {
  db: ScopedDb;
  caller: Caller;
  callerWith: (db: ScopedDb, userId?: string) => Caller;
  organizationId: string;
  actorId: string;
  own: Records;
  subject: Records;
};
type Options = {
  foreign?: boolean;
  unassigned?: boolean;
  omit?: readonly Right[];
  support?: boolean;
};
async function organization(db: ScopedDb, id: string) {
  await db.organization.create({
    data: {
      id,
      slug: id,
      displayName: id,
      legalName: id,
      status: 'ACTIVE',
      vertical: 'PHARMACY',
      requireApprovalAuthenticator: false,
    },
  });
}
async function branch(db: ScopedDb, id: string) {
  await db.pharmacyBranch.create({
    data: {
      id,
      code: id,
      name: id,
      addressLine: 'Fixture lane',
      city: 'Fixture city',
      provinceCode: 'PB',
    },
  });
}
async function seedRecords(db: ScopedDb, ids: Records) {
  await branch(db, ids.branchId);
  await db.pharmacyStockLocation.create({
    data: {
      id: ids.locationId,
      branchId: ids.branchId,
      code: 'STORE',
      name: 'Fixture shelf',
      kind: 'STORE',
    },
  });
  const item = await db.medicine.create({
    data: {
      id: ids.medicineId,
      productName: ids.medicineId,
      saleable: true,
      productFamily: 'FRONT_SHOP',
      retailPriceMinor: 1000,
      presentations: { create: { presentation: 'Fixture unit' } },
    },
    include: { presentations: true },
  });
  await db.packLevel.create({
    data: {
      id: ids.packId,
      presentationId: item.presentations[0]!.id,
      versionGroupId: ids.packId,
      version: 1,
      level: 'UNIT',
      unitsPerParent: 1,
      effectiveFrom: PAST,
    },
  });
  await db.pharmacySupplier.create({
    data: { id: ids.supplierId, name: ids.supplierId, authorized: true },
  });
  const licence = {
    supplierId: ids.supplierId,
    licenceType: 'Fixture',
    licenceNumber: 'D23',
    issuingAuthority: 'Fixture authority',
    issuedAt: PAST,
    expiresAt: FUTURE,
    recordedByUserId: 'fixture-filer',
  };
  await db.pharmacySupplierLicence.createMany({
    data: [
      { ...licence, id: ids.licenceId },
      { ...licence, verifiedAt: PAST, verifiedByUserId: 'fixture-reviewer' },
    ],
  });
  await db.pharmacyRequisition.create({
    data: {
      id: ids.reqId,
      branchId: ids.branchId,
      reference: ids.reqId,
      requestedByUserId: 'fixture-requester',
      lines: {
        create: {
          id: ids.lineId,
          lineNumber: 1,
          medicineId: ids.medicineId,
          packLevelId: ids.packId,
          quantityPacks: 1,
          canonicalUnitsPerPack: 1,
          canonicalUnits: 1,
        },
      },
    },
  });
  await db.pharmacyPurchaseOrder.create({
    data: {
      id: ids.orderId,
      branchId: ids.branchId,
      supplierId: ids.supplierId,
      reference: ids.orderId,
      createdByUserId: 'fixture-requester',
    },
  });
  await db.pharmacyGoodsReceipt.create({
    data: {
      id: ids.receiptId,
      branchId: ids.branchId,
      supplierId: ids.supplierId,
      purchaseOrderId: ids.orderId,
      reference: ids.receiptId,
      supplierInvoiceRef: ids.receiptId,
      supplierInvoiceDate: PAST,
      warrantyEvidenceRef: 'Fixture warranty',
      receivedByUserId: 'fixture-receiver',
      receivedAt: PAST,
    },
  });
  const ingest = await db.pharmacyDrapIngest.create({
    data: {
      sourceReference: ids.medicineId,
      adapter: 'MANUAL',
      kind: 'PRICE',
      payloadHash: 'fixture',
      matchStatus: 'MATCHED',
      matchDetails: {},
      ingestedById: 'fixture-filer',
    },
  });
  await db.pharmacyDrapPriceAlert.create({
    data: {
      ingestId: ingest.id,
      medicineId: ids.medicineId,
      notifiedPriceMinor: 100,
      effectiveDate: PAST,
    },
  });
}

export async function fixture(options: Options, test: (f: Fixture) => Promise<void>) {
  const namespace = 'd23_' + randomUUID().slice(0, 8);
  const organizationId = namespace + '_org';
  const actorId = namespace + '_buyer';
  const subjectOrg = options.foreign ? namespace + '_foreign' : organizationId;
  const own = targets(namespace + '_own');
  const subject = options.unassigned || options.foreign ? targets(namespace + '_subject') : own;
  // Roll back even successful calls and immutable evidence. Only arrangement runs with platform scope.
  const rollback = new Error('D23 fixture complete');
  try {
    await withPlatformDb(async (db) => {
      await organization(db, organizationId);
      if (options.foreign) await organization(db, subjectOrg);
      await withOrganizationDefaults(db, subjectOrg, () => seedRecords(db, subject));
      await withOrganizationDefaults(db, organizationId, async () => {
        if (subject !== own) await seedRecords(db, own);
        await db.organizationDepartment.create({ data: { key: 'Pharmacy', name: 'Pharmacy' } });
        await db.user.create({
          data: {
            id: actorId,
            email: actorId + '@fixture.invalid',
            name: 'Fixture buyer',
            password: fixturePassword,
            department: 'Pharmacy',
            title: 'Buyer',
          },
        });
        await db.userPermissionOverride.createMany({
          data: rights.map((capability) => ({
            userId: actorId,
            capability,
            reason: 'D23 fixture',
            effect: options.omit?.includes(capability) ? 'DENY' : 'ALLOW',
          })),
        });
        await db.pharmacyBranchAssignment.create({
          data: { branchId: own.branchId, userId: actorId },
        });
        await db.pharmacyCentralPurchasingAccess.create({
          data: { branchId: own.branchId, userId: actorId, grantedById: actorId },
        });
        await db.$queryRaw`SELECT set_config('app.current_user_id',${actorId},true)`;
        expect(
          await db.$queryRaw`SELECT current_setting('app.is_platform_admin') AS platform, current_setting('app.current_organization_id') AS org`
        ).toEqual([{ platform: 'false', org: organizationId }]);
        const callerWith = (client: ScopedDb, userId = actorId) =>
          root.createCaller({
            db: client,
            session: {
              expires: '2099-01-01',
              user: {
                id: userId,
                role: 'EMPLOYEE',
                department: 'Pharmacy',
                status: 'ACTIVE',
                organizationId,
                isSupportSession: options.support,
              },
            },
            entitlements: {
              organizationId,
              enabledModules: ['pharmacy-procurement'],
              modules: [],
              limits: {},
              activeSeats: 1,
              seatLimit: 10,
            },
            support: null,
            organization: { id: organizationId },
            requestMeta: { ip: null, userAgent: null },
            audit: { detail: {} },
          } as unknown as TRPCContext).pharmacyPurchasing;
        await db.$executeRawUnsafe('SAVEPOINT d23_case');
        try {
          await test({
            db,
            caller: callerWith(db),
            callerWith,
            organizationId,
            actorId,
            own,
            subject,
          });
        } catch (error) {
          await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d23_case');
          throw error;
        }
      });
      if (options.foreign)
        await withOrganizationDefaults(db, subjectOrg, async () => {
          expect((await db.pharmacySupplier.findMany()).map((row) => row.id)).toEqual([
            subject.supplierId,
          ]);
          expect(await db.restaurantStaffProfile.count()).toBe(0);
          expect(await db.restaurantOperatorCredential.count()).toBe(0);
        });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
    return;
  }
  throw new Error('Fixture transaction unexpectedly committed');
}

// Counts writes on this connection, across both businesses, including a transient insert/delete pair.
export async function writeCount(db: ScopedDb) {
  const [row] = await db.$queryRaw<
    { n: number }[]
  >`SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::int AS n FROM pg_stat_xact_user_tables`;
  return row!.n;
}

// Replace a single delegate operation. All other reads and the tRPC middleware keep the tenant-scoped runtime client.
export function intercept(
  db: ScopedDb,
  model: keyof ScopedDb,
  method: string,
  replacement: (args: unknown) => unknown
): ScopedDb {
  const scoped: ScopedDb = new Proxy(db, {
    get(target, key, receiver) {
      if (key === '$transaction')
        return (operation: (tx: ScopedDb) => Promise<unknown>) => operation(scoped);
      const value = Reflect.get(target, key, receiver);
      if (key !== model) return value;
      return new Proxy(value, {
        get(delegate, operation) {
          return operation === method ? replacement : Reflect.get(delegate, operation);
        },
      });
    },
  });
  return scoped;
}
