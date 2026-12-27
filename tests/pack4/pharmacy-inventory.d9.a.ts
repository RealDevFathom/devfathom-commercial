import { createHash, randomUUID } from 'node:crypto';

import type { inferRouterInputs } from '@trpc/server';
import { expect } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { seedDepartments } from '@/lib/test-support/departments';
import type { pharmacyInventoryRouter } from '@/server/routers/pharmacy-inventory';
import type { TRPCContext } from '@/server/trpc';

type Inputs = inferRouterInputs<typeof pharmacyInventoryRouter>;
export type Name = keyof Inputs;
export type Caller = ReturnType<typeof pharmacyInventoryRouter.createCaller>;
export const day = new Date(Date.now() + 20 * 86400000);
export const reason = 'D9 synthetic stock review';
export const notice = {
  kind: 'RECALL' as const,
  sourceReference: 'D9 notice',
  drapRegistrationNumber: 'D9-001',
  reason,
};

// IDs only need to be unique within the rolled-back transaction. Sharing the target
// string across different tables lets each call use the same existing/absent pair.
export function inputs(branchId: string, id: string, actorId: string) {
  const position = { inventoryLotId: id, stockLocationId: id };
  const at = { branchId, ...position };
  const key = 'd9-stock-command';
  const hold = { ...at, units: 1, reason, idempotencyKeyPrefix: key };
  const transfer = { branchId, transferId: id };
  const transferLine = {
    sourceLotId: id,
    sourceStockLocationId: id,
    destinationStockLocationId: id + '-to',
    quantityUnits: 2,
  };
  const signal = { branchId, signalId: id };
  const recall = { recallNoticeId: id };
  return {
    ingestDrapManual: { notices: [notice] },
    ingestDrapFile: { contents: JSON.stringify([notice]) },
    confirmDrapPrice: { proposalId: id },
    drapRecallQueue: undefined,
    confirmDrapRecall: { ingestId: id },
    dismissDrapRecall: { ingestId: id, reason },
    drapRecallActions: recall,
    drapRecallUntrackedStock: { recallNoticeIds: [id] },
    reverseDrapRecall: { ...recall, reason },
    createLocation: { branchId, code: 'D9-NEW', name: 'D9 shelf', kind: 'STORE' },
    recordTemperature: { branchId, stockLocationId: id, recordedAt: day, temperatureC: 4 },
    importTemperatureCsv: {
      branchId,
      stockLocationId: id,
      csv: 'recordedAt,temperatureC\n' + day.toISOString() + ',4',
    },
    coldChainSensors: { branchId },
    enrollColdChainSensor: {
      branchId,
      stockLocationId: id,
      name: 'D9 logger',
      deviceIdentifier: 'D9-sensor',
    },
    rotateColdChainSensorSecret: { branchId, sensorId: id },
    revokeColdChainSensor: { branchId, sensorId: id },
    temperatureZoneStatuses: { branchId },
    configureTemperatureMonitoring: {
      branchId,
      stockLocationId: id,
      expectedTemperatureReadingIntervalMinutes: 30,
      temperatureExcursionDurationMinutes: 10,
    },
    registerBatch: {
      medicineId: id,
      batchNumber: 'D9 extra',
      printedExpiry: day,
      expiryPrecision: 'DAY',
    },
    setBatchState: { manufacturingBatchId: id, state: 'QUARANTINED', reason },
    receiveLot: {
      branchId,
      manufacturingBatchId: id,
      packLevelId: id,
      stockLocationId: id,
      unitsPerPack: 10,
      supplierName: 'D9 supplier',
      supplierInvoiceRef: 'D9-INV',
      unitCostMinor: 100,
      printedMrpMinor: 500,
      printedExpiry: day,
      expiryPrecision: 'DAY',
      quantityUnits: 100,
      idempotencyKey: key,
    },
    allocateForSale: { branchId, medicineId: id, requiredUnits: 1, idempotencyKeyPrefix: key },
    breakPack: { ...at, requiredLooseUnits: 6, idempotencyKey: key },
    transfer: {
      branchId,
      inventoryLotId: id,
      fromStockLocationId: id,
      toStockLocationId: id + '-to',
      units: 1,
      idempotencyKeyPrefix: key,
    },
    createCount: {
      branchId,
      varianceThreshold: 0,
      readings: [{ ...position, countedSealedPacks: 9, countedLooseUnits: 5 }],
    },
    dailyCycleCountList: { branchId },
    approveCount: { branchId, countId: id, idempotencyKeyPrefix: key },
    writeOff: {
      ...at,
      units: 1,
      witnessId: id,
      witnessPin: '0000',
      reason,
      evidenceRef: 'D9 QA',
      idempotencyKey: key,
    },
    quarantinePart: hold,
    releaseQuarantinedPart: hold,
    releaseSafetyQuarantine: hold,
    allocateTransfer: { branchId, toBranchId: branchId + '-to', lines: [transferLine] },
    branchTransferSettings: undefined,
    setBranchTransfersEnabled: { enabled: true },
    allocateRequestedTransfer: transfer,
    approveTransfer: transfer,
    dispatchTransfer: { ...transfer, idempotencyKeyPrefix: key },
    receiveTransferLine: { ...transfer, lineId: id, receivedUnits: 1, idempotencyKeyPrefix: key },
    createRecall: { batchId: id, reference: 'D9-new-recall', reason },
    recallTrace: recall,
    acknowledgeRecall: { branchId, ...recall },
    closeRecall: recall,
    reserveSupplierClaim: { branchId, inventoryLotId: id, reservedUnits: 1, returnBy: day },
    shelfLabels: { branchId, source: { kind: 'MEDICINES', medicineIds: [id] } },
    nearExpiryBoard: { branchId },
    inventoryLotPage: { branchId },
    readStockLabel: { branchId, photo: { contentType: 'image/png', dataBase64: 'AA==' } },
    stockValuation: { branchId },
    onHand: { branchId, medicineId: id },
    approveSafetyStock: { branchId, medicineId: id, safetyStockUnits: 10 },
    refreshStockSignals: { branchId },
    markStaleSignals: { branchId },
    acknowledgeSignal: signal,
    snoozeSignal: { ...signal, until: day, reason },
    dismissSignal: { ...signal, reason },
    createDraftAction: {
      ...signal,
      kind: 'DRAFT_TRANSFER',
      fromBranchId: branchId + '-to',
      lines: [transferLine],
      idempotencyKey: key,
    },
    stockSignalDashboard: { branchId },
    stockSignalDigest: { branchId, ownerUserId: actorId },
    expiryBoardLots: { branchId },
    draftExpiryMarkdown: { ...at, markdownPercent: 20, reason },
    draftExpiryReturn: { ...at, supplierId: id, units: 1, reason },
    draftExpiryReturnClaim: { branchId, supplierId: id, positions: [position], reason },
    quarantineExpiring: { ...at, units: 1, reason, requestKey: key },
    recordUnrecordedBatch: { branchId, inventoryLotId: id, batchNumber: 'D9 recorded' },
    transferBoard: { branchId },
    receiveTransferWithVariance: {
      ...transfer,
      lines: [{ lineId: id, receivedUnits: 2 }],
      idempotencyKeyPrefix: key,
    },
  } satisfies Inputs;
}

export const names = Object.keys(inputs('d9-branch', 'd9-target', 'd9-member')) as Name[];
export function call(api: Caller, name: Name, branch: string, target: string, member: string) {
  const data = inputs(branch, target, member);
  // The same key selects the procedure and its type-checked input.
  return api[name](data[name] as never);
}

export async function checkDatabase() {
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  const [roles] = await withPlatformDb(
    (db) => db.$queryRaw<
      Array<{
        major: number;
        separate: boolean;
        runtimeRestricted: boolean;
        ownerRestricted: boolean;
      }>
    >`SELECT current_setting('server_version_num')::int / 10000 AS major,
      r.oid <> o.oid AS separate, NOT (r.rolsuper OR r.rolbypassrls) AS "runtimeRestricted",
      NOT (o.rolsuper OR o.rolbypassrls) AS "ownerRestricted"
      FROM pg_database d JOIN pg_roles o ON o.oid=d.datdba
      JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`
  );
  expect(roles).toEqual({
    major: 16,
    separate: true,
    runtimeRestricted: true,
    ownerRestricted: true,
  });
}

type Member =
  'anonymous' | 'inventory' | 'safety' | 'both' | 'neither' | 'other' | 'unassigned' | 'owner';
export type Fixture = {
  db: ScopedDb;
  org: string;
  branch: string;
  sibling: string;
  target: string;
  api: (member: Member, support?: boolean, client?: ScopedDb) => Caller;
};

async function seed(db: ScopedDb, org: string, branch: string, target: string, stock: boolean) {
  await seedDepartments(db, [org], ['LEADERSHIP']);
  const address = { addressLine: 'D9 test street', city: 'Test City', provinceCode: 'PB' };
  for (const id of [branch, branch + '-to'])
    await db.pharmacyBranch.create({ data: { id, code: id, name: id, ...address } });
  for (const [label, grants] of Object.entries({
    inventory: ['pharmacy:inventory'],
    safety: ['pharmacy:safety'],
    both: ['pharmacy:inventory', 'pharmacy:safety'],
    neither: [],
    unassigned: ['pharmacy:inventory', 'pharmacy:safety'],
    other: ['pharmacy:inventory', 'pharmacy:safety'],
    owner: ['*'],
  })) {
    const role = await db.organizationRole.create({
      data: {
        key: label,
        name: label,
        isSystem: label === 'owner',
        permissions: { create: grants.map((capability) => ({ capability, effect: 'ALLOW' })) },
      },
    });
    const id = org + '-' + label;
    await db.user.create({
      data: {
        id,
        name: label,
        email: id + '@example.test',
        role: label === 'owner' ? 'ADMIN' : 'EMPLOYEE',
        department: 'LEADERSHIP',
        title: 'QA',
        organizationRoleId: role.id,
      },
    });
    await db.pharmacyBranchAssignment.create({
      data: { branchId: label === 'unassigned' ? branch + '-to' : branch, userId: id },
    });
  }
  if (!stock) return;
  const medicine = await db.medicine.create({
    data: {
      id: target,
      productName: 'D9 synthetic tablet',
      productFamily: 'PHARMACEUTICAL',
      otc: true,
      saleable: true,
      drapRegistrationNumber: notice.drapRegistrationNumber,
      presentations: { create: { organizationId: org, presentation: 'D9 tablet' } },
    },
    include: { presentations: true },
  });
  await db.packLevel.create({
    data: {
      id: target,
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: 'd9-strip',
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: new Date(0),
    },
  });
  for (const id of [target, target + '-to'])
    await db.pharmacyStockLocation.create({
      data: { id, branchId: branch, code: id, name: id, kind: 'STORE' },
    });
  await db.pharmacyManufacturingBatch.create({
    data: {
      id: target,
      medicineId: target,
      batchNumber: 'D9-batch',
      expiresAt: day,
      expiryPrecision: 'DAY',
    },
  });
  await db.pharmacyInventoryLot.create({
    data: {
      id: target,
      branchId: branch,
      manufacturingBatchId: target,
      packLevelId: target,
      unitsPerPack: 10,
      supplierName: 'D9 supplier',
      supplierInvoiceRef: 'D9 baseline',
      unitCostMinor: 100,
      printedMrpMinor: 500,
      receivedExpiresAt: day,
      receivedExpiryPrecision: 'DAY',
      receivedAt: new Date(),
    },
  });
  await db.pharmacyStockMovement.create({
    data: {
      branchId: branch,
      inventoryLotId: target,
      stockLocationId: target,
      kind: 'RECEIPT',
      disposition: 'AVAILABLE',
      quantityUnits: 95,
      sealedPackDelta: 9,
      looseUnitDelta: 5,
      actorId: org + '-inventory',
      idempotencyKey: 'd9-baseline',
    },
  });
  await db.pharmacyRecallNotice.create({
    data: {
      id: target,
      batchId: target,
      reference: 'D9 baseline',
      reason,
      createdById: org + '-safety',
    },
  });
  await db.pharmacyDrapIngest.create({
    data: {
      id: target,
      sourceReference: 'D9 ingest',
      adapter: 'MANUAL',
      kind: 'RECALL',
      payloadHash: 'D9',
      matchStatus: 'MATCHED',
      matchDetails: {
        medicineId: target,
        batchIds: [target],
        batches: [{ id: target, batchNumber: 'D9-batch' }],
      },
      recallPayload: { reason },
      reviewStatus: 'PENDING_REVIEW',
      ingestedById: org + '-safety',
    },
  });
  await db.pharmacyPriceChangeProposal.create({
    data: {
      id: target,
      ingestId: target,
      medicineId: target,
      currentPriceMinor: 100,
      notifiedPriceMinor: 101,
      effectiveDate: day,
    },
  });
}

// Real document IDs behind the refusal matrix. The retry suite constructs its
// own workflow states so a first submission has an observable effect.
async function seedGuardTargets(db: ScopedDb, org: string, branch: string, id: string) {
  const actor = org + '-inventory';
  await db.pharmacySupplier.create({ data: { id, name: 'D9 distributor' } });
  await db.pharmacyColdChainSensor.create({
    data: {
      id,
      branchId: branch,
      stockLocationId: id,
      name: 'D9 logger',
      deviceIdentifier: 'fixture-' + id,
      secretHash: createHash('sha256').update(id).digest('hex'),
      enrolledByActorId: actor,
    },
  });
  await db.pharmacyInventoryCount.create({
    data: { id, branchId: branch, varianceThreshold: 0, createdById: actor },
  });
  await db.pharmacyStockLocation.create({
    data: {
      id: id + '-dest',
      branchId: branch + '-to',
      code: 'DEST',
      name: 'D9 destination',
      kind: 'STORE',
    },
  });
  await db.pharmacyInterbranchTransfer.create({
    data: {
      id,
      fromBranchId: branch,
      toBranchId: branch + '-to',
      allocatedById: actor,
      lines: {
        create: {
          id,
          sourceBranchId: branch,
          sourceLotId: id,
          sourceStockLocationId: id,
          destinationStockLocationId: id + '-dest',
          quantityUnits: 2,
        },
      },
    },
  });
  await db.pharmacyStockSignal.create({
    data: {
      id,
      branchId: branch,
      medicineId: id,
      kind: 'LOW_STOCK',
      dedupKey: id,
      cause: 'D9',
      ownerUserId: actor,
      dueAt: day,
      explanation: reason,
      dataWindowStart: new Date(0),
      dataWindowEnd: new Date(),
      sourceObservedAt: new Date(),
      freshnessSeconds: 60,
      confidence: 'EXACT',
      neededUnits: 120,
      onHandUnits: 95,
      inboundUnits: 0,
      computedAt: new Date(),
    },
  });
}
export function guardScenario(test: (f: Fixture) => Promise<void>, foreign = false) {
  return scenario(test, foreign, true);
}

// Keep setup, caller requests and observations on one transaction, then discard
// the whole fixture even on a failed assertion. Only setup uses platform scope.
export async function scenario(
  test: (f: Fixture) => Promise<void>,
  foreign = false,
  guardTargets = false
) {
  const { withPlatformDb, withOrganizationDefaults } = await import('@/lib/tenancy/scoped-db');
  const { router } = await import('@/server/trpc');
  const { pharmacyInventoryRouter } = await import('@/server/routers/pharmacy-inventory');
  const root = router({ pharmacyInventory: pharmacyInventoryRouter });
  const tag = randomUUID().slice(0, 12);
  const org = 'd9-' + tag,
    other = org + '-other',
    branch = 'b-' + tag,
    target = 't-' + tag;
  const rollback = new Error('discard D9 synthetic fixture');
  try {
    await withPlatformDb(
      async (db) => {
        for (const tenant of foreign ? [org, other] : [org]) {
          await db.organization.create({
            data: {
              id: tenant,
              slug: tenant,
              legalName: 'D9 synthetic',
              displayName: 'D9 synthetic',
              vertical: 'PHARMACY',
              status: 'ACTIVE',
              deploymentMode: 'SHARED',
              requireApprovalAuthenticator: false,
            },
          });
          await withOrganizationDefaults(db, tenant, (tx) =>
            seed(tx, tenant, tenant === org ? branch : branch + '-other', target, tenant === org)
          );
        }
        if (guardTargets)
          await withOrganizationDefaults(db, org, (tx) =>
            seedGuardTargets(tx, org, branch, target)
          );
        const tenant = foreign ? other : org;
        await withOrganizationDefaults(db, tenant, async (tx) => {
          const api = (member: Member, support = false, client = tx) => {
            const id = tenant + '-' + member;
            const ctx = {
              db: client,
              entitlements: {
                organizationId: tenant,
                enabledModules: ['pharmacy-inventory'],
                modules: [],
                limits: {},
                seatLimit: 10,
                activeSeats: 1,
              },
              organization: { id: tenant, vertical: 'PHARMACY' },
              session:
                member === 'anonymous'
                  ? null
                  : {
                      expires: 'later',
                      user: {
                        id,
                        organizationId: tenant,
                        status: 'ACTIVE',
                        role: member === 'owner' ? 'ADMIN' : 'EMPLOYEE',
                        department: 'LEADERSHIP',
                      },
                    },
              support: support
                ? { supportSessionId: 'd9-support', platformUserId: 'd9-operator' }
                : null,
              requestMeta: { ip: null, userAgent: null },
              audit: { detail: {}, db: tx },
            };
            return root.createCaller(async () => {
              await tx.$queryRaw`SELECT set_config('app.current_user_id', ${member === 'anonymous' ? '' : id}, true)`;
              return ctx as unknown as TRPCContext;
            }).pharmacyInventory;
          };
          await test({ db: tx, org: tenant, branch, sibling: branch + '-to', target, api });
        });
        throw rollback;
      },
      { timeout: 60000 }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

export function writes(db: ScopedDb) {
  // Per-transaction counters include trigger writes and changes to rows hidden
  // from the actor by RLS. Audit records are legitimate effects of a refusal.
  return db.$queryRaw<Array<{ relname: string; changes: bigint }>>`SELECT relname,
    n_tup_ins+n_tup_upd+n_tup_del AS changes FROM pg_stat_xact_user_tables
    WHERE n_tup_ins+n_tup_upd+n_tup_del > 0 AND relname <> 'audit_logs' ORDER BY relname`;
}
