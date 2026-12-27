import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  call,
  checkDatabase,
  day,
  inputs,
  reason,
  scenario,
  writes,
  type Caller,
  type Fixture,
  type Name,
} from './pharmacy-inventory.d9.a';

// Normal requests audit outside the stock transaction. Suppress only that sink
// so an audit insert cannot replace a duplicate-key error on the open savepoint.
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

// Known unkeyed writes. On the second request, stop at this delegate, before
// another stock document, business event, credential or timestamp can persist.
const unguarded = {
  recordTemperature: ['pharmacyTemperatureLog', 'createMany'],
  importTemperatureCsv: ['pharmacyTemperatureLog', 'createMany'],
  rotateColdChainSensorSecret: ['pharmacyColdChainSensor', 'update'],
  createCount: ['pharmacyInventoryCount', 'create'],
  reserveSupplierClaim: ['pharmacySupplierClaim', 'create'],
  allocateTransfer: ['pharmacyInterbranchTransfer', 'create'],
  setBatchState: ['pharmacyManufacturingBatch', 'update'],
  approveSafetyStock: ['pharmacySafetyStock', 'upsert'],
  acknowledgeSignal: ['pharmacyStockSignal', 'update'],
  snoozeSignal: ['pharmacyStockSignal', 'update'],
  dismissSignal: ['pharmacyStockSignal', 'update'],
  refreshStockSignals: ['pharmacyStockSignal', 'update'],
} as const satisfies Partial<Record<Name, readonly [keyof ScopedDb, string]>>;

function stopRepeat(
  db: ScopedDb,
  [model, operation]: readonly [keyof ScopedDb, string],
  stop: () => never
): ScopedDb {
  const bounded: ScopedDb = new Proxy(db, {
    get(target, key) {
      if (key === '$transaction') return (run: (inner: ScopedDb) => unknown) => run(bounded);
      const delegate = Reflect.get(target, key);
      if (key !== model) return delegate;
      return new Proxy(delegate, {
        get(original, method) {
          return method === operation ? stop : Reflect.get(original, method);
        },
      });
    },
  });
  return bounded;
}

// Snapshot every tenant business table touched by the fixture or procedure,
// including trigger-maintained balances. The catalog supplies the table names.
// Exclude audit rows (each request is audited) and ORM maintenance timestamps.
async function snapshot(db: ScopedDb, org: string) {
  const result: Record<string, unknown> = {};
  for (const { relname } of await writes(db)) {
    if (!/^[a-z_0-9]+$/.test(relname)) throw new Error('Unexpected relation name');
    const rows = await db.$queryRawUnsafe<Array<{ fact: unknown }>>(
      `SELECT to_jsonb(r)-'updatedAt' AS fact FROM "${relname}" r
       WHERE to_jsonb(r)->>$1 = $2 ORDER BY fact`,
      relname === 'organizations' ? 'id' : 'organizationId',
      org
    );
    if (rows.length) result[relname] = rows.map((row) => row.fact);
  }
  return result;
}

async function signal({ db, org, branch, target }: Fixture) {
  await db.pharmacyStockSignal.create({
    data: {
      id: target,
      branchId: branch,
      kind: 'LOW_STOCK',
      dedupKey: 'D9-stock',
      medicineId: target,
      cause: 'D9 low',
      ownerUserId: org + '-inventory',
      dueAt: day,
      explanation: reason,
      dataWindowStart: new Date(0),
      dataWindowEnd: new Date(),
      sourceObservedAt: new Date(),
      freshnessSeconds: 60,
      confidence: 'EXACT',
      neededUnits: 120,
      onHandUnits: 100,
      inboundUnits: 0,
      computedAt: new Date(0),
    },
  });
}

async function transferFixture(f: Fixture, name: Name) {
  const { db, org, branch, sibling, target, api } = f;
  const start = new Date('2020-01-01T00:00:00Z');
  const rule = await db.jurisdictionRuleSet.findFirstOrThrow({ orderBy: { id: 'asc' } });
  for (const branchId of [branch, sibling])
    await db.branchRegulatoryProfile.create({
      data: {
        branchId,
        version: 1,
        effectiveFrom: start,
        provinceCode: 'PB',
        jurisdictionRuleSetId: rule.id,
        premises: { addressLine: 'D9 test street', city: 'Test City' },
        licenceCategory: 'TEST',
        licenceNumber: branchId,
        licenceValidFrom: start,
        licenceValidTo: day,
        licenceEvidenceFileRef: 'D9 evidence',
        permittedSchedules: [],
        qualifiedPersonRegistration: 'D9-QP',
        qualifiedPersonValidFrom: start,
        qualifiedPersonValidTo: day,
        qualifiedPersonCoverageRosterRef: 'D9-roster',
        fiscalStatus: 'TEST',
        retentionPolicy: {},
      },
    });
  await api('owner').setBranchTransfersEnabled({ enabled: true });
  await db.pharmacyStockLocation.create({
    data: {
      id: target + '-dest',
      branchId: sibling,
      code: 'D9-dest',
      name: 'D9 destination',
      kind: 'STORE',
    },
  });
  const allocation = {
    branchId: branch,
    toBranchId: sibling,
    lines: [
      {
        sourceLotId: target,
        sourceStockLocationId: target,
        destinationStockLocationId: target + '-dest',
        quantityUnits: 2,
      },
    ],
  };
  if (name === 'allocateTransfer') return (a: Caller) => a.allocateTransfer(allocation);
  const transfer = await api('inventory').allocateTransfer(allocation);
  const source = { branchId: branch, transferId: transfer.id };
  if (name === 'allocateRequestedTransfer') {
    await db.pharmacyInterbranchTransfer.update({
      where: { id: transfer.id },
      data: { status: 'DRAFT' },
    });
    return (a: Caller) => a.allocateRequestedTransfer(source);
  }
  if (name === 'approveTransfer') return (a: Caller) => a.approveTransfer(source);
  await api('both').approveTransfer(source);
  const dispatch = { ...source, idempotencyKeyPrefix: 'd9-dispatch' };
  if (name === 'dispatchTransfer') return (a: Caller) => a.dispatchTransfer(dispatch);
  await api('both').dispatchTransfer(dispatch);
  await db.pharmacyBranchAssignment.create({ data: { userId: org + '-both', branchId: sibling } });
  const line = await db.pharmacyInterbranchTransferLine.findFirstOrThrow({
    where: { transferId: transfer.id },
  });
  const receipt = {
    branchId: sibling,
    transferId: transfer.id,
    idempotencyKeyPrefix: 'd9-receipt',
  };
  if (name === 'receiveTransferLine')
    return (a: Caller) => a.receiveTransferLine({ ...receipt, lineId: line.id, receivedUnits: 2 });
  return (a: Caller) =>
    a.receiveTransferWithVariance({ ...receipt, lines: [{ lineId: line.id, receivedUnits: 2 }] });
}

async function prepare(f: Fixture, name: Name): Promise<(api: Caller) => Promise<unknown>> {
  const { api, db, org, branch, target } = f;
  const data = inputs(branch, target, org + '-both');
  switch (name) {
    case 'allocateTransfer':
    case 'allocateRequestedTransfer':
    case 'approveTransfer':
    case 'dispatchTransfer':
    case 'receiveTransferLine':
    case 'receiveTransferWithVariance':
      return transferFixture(f, name);
    case 'approveCount': {
      const count = await api('inventory').createCount(data.createCount);
      return (a) => a.approveCount({ ...data.approveCount, countId: count.id });
    }
    case 'enrollColdChainSensor':
    case 'rotateColdChainSensorSecret':
    case 'revokeColdChainSensor': {
      await db.pharmacyStockLocation.update({
        where: { id: target },
        data: { coldChain: true, minimumTemperatureC: 2, maximumTemperatureC: 8 },
      });
      if (name === 'enrollColdChainSensor') break;
      const { sensor } = await api('inventory').enrollColdChainSensor(data.enrollColdChainSensor);
      const input = { branchId: branch, sensorId: sensor.id };
      return (a) => a[name](input);
    }
    case 'markStaleSignals':
    case 'acknowledgeSignal':
    case 'snoozeSignal':
    case 'dismissSignal':
      await signal(f);
      break;
    case 'draftExpiryReturn':
    case 'draftExpiryReturnClaim':
      await db.pharmacySupplier.create({ data: { id: target, name: 'D9 supplier' } });
      break;
    case 'releaseQuarantinedPart':
      await api('inventory').quarantineExpiring({ ...data.quarantineExpiring, units: 5 });
      break;
    case 'closeRecall':
      await api('safety').acknowledgeRecall(data.acknowledgeRecall);
      break;
    case 'reverseDrapRecall': {
      await api('safety').confirmDrapRecall(data.confirmDrapRecall);
      const ingest = await db.pharmacyDrapIngest.findUniqueOrThrow({ where: { id: target } });
      return (a) => a.reverseDrapRecall({ recallNoticeId: ingest.recallNoticeId!, reason });
    }
    case 'recordUnrecordedBatch':
      await db.pharmacyManufacturingBatch.update({
        where: { id: target },
        data: { batchNumber: null },
      });
      break;
    case 'createDraftAction': {
      await db.userPermissionOverride.create({
        data: {
          userId: org + '-both',
          capability: 'pharmacy:procurement',
          effect: 'ALLOW',
          reason,
        },
      });
      await api('both').approveSafetyStock({ ...data.approveSafetyStock, safetyStockUnits: 200 });
      const { signals } = await api('both').refreshStockSignals({ branchId: branch });
      const low = signals.find((s) => s.kind === 'LOW_STOCK' || s.kind === 'STOCKOUT');
      expect(low).toBeDefined();
      return (a) =>
        a.createDraftAction({
          kind: 'DRAFT_REQUISITION',
          branchId: branch,
          signalId: low!.id,
          medicineId: target,
          packLevelId: target,
          canonicalUnitsPerPack: 10,
          quantityPacks: 1,
          reference: 'D9 req',
          idempotencyKey: 'd9-draft',
        });
    }
    case 'writeOff': {
      const witnessId = org + '-safety';
      const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
      const profile = await db.restaurantStaffProfile.create({
        data: { userId: witnessId, displayName: 'D9 witness' },
      });
      await db.restaurantOperatorCredential.create({
        data: {
          staffProfileId: profile.id,
          type: 'PIN',
          credentialHash: await hashOperatorCredential('PIN', '0000'),
        },
      });
      // Credential verification normally opens an independent transaction.
      // Bind it to this rollback-only tenant fixture so it can see the witness.
      return async (a) => {
        const scoped = await import('@/lib/tenancy/scoped-db');
        const binding = vi.spyOn(scoped, 'withTenantDb').mockImplementation(async (tenant, fn) => {
          expect(tenant).toBe(org);
          return fn(db);
        });
        try {
          return await a.writeOff({ ...data.writeOff, witnessId });
        } finally {
          binding.mockRestore();
        }
      };
    }
  }
  return (a) => call(a, name, branch, target, org + '-both');
}

const duplicate = { code: 'CONFLICT', message: 'A record with these details already exists.' };
const applied = { code: 'BAD_REQUEST', message: 'INVALID_STATE' };
const repeatRefusals: Partial<Record<Name, { message: string; code?: string }>> = {
  confirmDrapRecall: applied,
  dismissDrapRecall: applied,
  reverseDrapRecall: { message: 'NOT_FOUND' },
  createLocation: duplicate,
  registerBatch: duplicate,
  receiveLot: duplicate,
  allocateForSale: duplicate,
  approveCount: applied,
  writeOff: duplicate,
  quarantinePart: duplicate,
  allocateRequestedTransfer: applied,
  approveTransfer: { code: 'BAD_REQUEST', message: 'COAUTH_REQUIRED' },
  dispatchTransfer: applied,
  receiveTransferLine: { code: 'FORBIDDEN', message: 'CROSS_BRANCH_REFERENCE' },
  receiveTransferWithVariance: applied,
  acknowledgeRecall: duplicate,
  createRecall: duplicate,
  closeRecall: applied,
  recordUnrecordedBatch: {
    code: 'BAD_REQUEST',
    message: 'This lot already has a batch number recorded.',
  },
  enrollColdChainSensor: { code: 'CONFLICT', message: 'DUPLICATE_DEVICE_IDENTIFIER' },
};

const ordinary: Name[] = [
  'ingestDrapManual',
  'ingestDrapFile',
  'confirmDrapRecall',
  'dismissDrapRecall',
  'reverseDrapRecall',
  'createLocation',
  'configureTemperatureMonitoring',
  'registerBatch',
  'receiveLot',
  'allocateForSale',
  'breakPack',
  'transfer',
  'approveCount',
  'writeOff',
  'quarantinePart',
  'releaseQuarantinedPart',
  'allocateRequestedTransfer',
  'approveTransfer',
  'dispatchTransfer',
  'receiveTransferLine',
  'receiveTransferWithVariance',
  'acknowledgeRecall',
  'createRecall',
  'closeRecall',
  'markStaleSignals',
  'createDraftAction',
  'draftExpiryMarkdown',
  'draftExpiryReturn',
  'draftExpiryReturnClaim',
  'quarantineExpiring',
  'recordUnrecordedBatch',
  'setBranchTransfersEnabled',
  'enrollColdChainSensor',
  'revokeColdChainSensor',
];

describe.skipIf(!url)('D9 inventory retries', () => {
  beforeAll(checkDatabase);
  afterAll(async () => {
    const { db } = await import('@/lib/db');
    await db.$disconnect();
  });

  it('accounts for every mutation’s repeat behavior', async () => {
    const { pharmacyInventoryRouter } = await import('@/server/routers/pharmacy-inventory');
    const mutations = Object.entries(pharmacyInventoryRouter._def.procedures)
      .filter(([, p]) => p._def.type === 'mutation')
      .map(([key]) => key);
    // The safety-release retry already has a real caller/ledger regression in
    // pharmacy-inventory.quarantine-release.db.test.ts. Price confirmation always refuses.
    expect(
      [
        ...ordinary,
        ...Object.keys(unguarded),
        'releaseSafetyQuarantine',
        'confirmDrapPrice',
        'readStockLabel',
      ].sort()
    ).toEqual(mutations.sort());
  });
  it('reading a pack twice leaves business records unchanged', async () => {
    const sharp = (await import('sharp')).default;
    const reader = await import('@/lib/pharmacy/stock-label-reader');
    const scan = vi.spyOn(reader, 'readStockLabel').mockResolvedValue({
      batch: 'LOT123',
      expiry: 'EXP 10/2029',
      price: 'MRP Rs. 125',
      gtin: '01234567890128',
      serialPrinted: false,
    });
    try {
      const sample = await sharp({
        create: { width: 40, height: 20, channels: 3, background: 'white' },
      })
        .png()
        .toBuffer();
      await scenario(async ({ db, api, branch, org }) => {
        const before = await snapshot(db, org);
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(
            api('inventory').readStockLabel({
              branchId: branch,
              photo: { contentType: 'image/png', dataBase64: sample.toString('base64') },
            })
          ).resolves.toMatchObject({ batch: 'LOT123', priceMinor: 12500 });
        }
        expect(await snapshot(db, org)).toEqual(before);
      });
    } finally {
      scan.mockRestore();
    }
  });
  it('leaves informational price notices unchanged on both attempts', async () => {
    const { DRAP_PRICE_INFORMATION_ONLY } = await import('@/lib/pharmacy/pricing');
    await scenario(async ({ db, api, target }) => {
      const before = await writes(db);
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(api('safety').confirmDrapPrice({ proposalId: target })).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: DRAP_PRICE_INFORMATION_ONLY,
        });
      expect(await writes(db)).toEqual(before);
    });
  });
  it.each(ordinary)('%s changes business data exactly once', async (name) => {
    await scenario(async (f) => {
      const run = await prepare(f, name);
      const api = f.api(name === 'setBranchTransfersEnabled' ? 'owner' : 'both');
      const before = await snapshot(f.db, f.org);
      await run(api);
      const after = await snapshot(f.db, f.org);
      expect(after).not.toEqual(before);
      // A repeat may replay or reject an already-applied command. A rejected
      // tRPC request rolls back, including any writes before a uniqueness check.
      await f.db.$executeRawUnsafe('SAVEPOINT d9_repeat');
      try {
        await run(api);
      } catch (error) {
        await f.db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d9_repeat');
        const refusal = repeatRefusals[name];
        expect(refusal, 'unexpected error on an ordinary replay').toBeDefined();
        expect(error).toMatchObject(refusal!);
      }
      expect(await snapshot(f.db, f.org)).toEqual(after);
    });
  });

  describe.each(Object.entries(unguarded))('%s repeat', (key, operation) => {
    let attempted: boolean;
    beforeAll(async () => {
      attempted = false;
      const name = key as keyof typeof unguarded;
      await scenario(async (f) => {
        const run = await prepare(f, name);
        const before = await snapshot(f.db, f.org);
        await run(f.api('both'));
        const first = await snapshot(f.db, f.org);
        expect(first).not.toEqual(before);
        const stopped = new Error('D9 stopped a repeated write');
        const scoped = stopRepeat(f.db, operation, () => {
          attempted = true;
          throw stopped;
        });
        try {
          await run(f.api('both', false, scoped));
        } catch (error) {
          if (!attempted) throw error;
        }
        expect(await snapshot(f.db, f.org)).toEqual(first);
      });
    });
    // The same request reaches the unguarded business write a second time.
    it.fails('does not issue a second business write', () => expect(attempted).toBe(false));
  });
});
