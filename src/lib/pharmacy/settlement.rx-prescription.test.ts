import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
// The pharmacy:dispense grant has its own suites; here the payer holds it.
vi.mock('@/lib/abac', () => ({ can: vi.fn(async () => true) }));
const batchSafety = vi.hoisted(() => ({
  assertSaleBatchesSellable: vi.fn(async () => new Map()),
}));
vi.mock('./sale-batch-safety', () => ({
  assertSaleBatchesSellable: batchSafety.assertSaleBatchesSellable,
}));
const postings = vi.hoisted(() => ({ postTenderEntry: vi.fn(), postSaleLineEntry: vi.fn() }));
vi.mock('./finance-postings', async () => ({
  ...(await vi.importActual<typeof import('./finance-postings')>('./finance-postings')),
  postTenderEntry: postings.postTenderEntry,
  postSaleLineEntry: postings.postSaleLineEntry,
}));
vi.mock('./regulatory', async () => ({
  ...(await vi.importActual<typeof import('./regulatory')>('./regulatory')),
  assertStoredPharmacyMayOperate: vi.fn(async () => undefined),
}));

import { completePaidPharmacySale } from './sale-completion';
import { applyPharmacyTender } from './settlement';

const scope = { organizationId: 'org-1', branchId: 'branch-1', actorId: 'pharmacist-1' };

function rxLine(prescriptionLineId: string | null) {
  return {
    id: 'line-1',
    quantity: 1,
    unitPriceMinor: 100,
    discountMinor: 0,
    prescriptionLineId,
    medicine: {
      organizationId: 'org-1',
      productName: 'Amoxicillin 500mg',
      rx: true,
      restricted: false,
      controlled: false,
      strengths: [],
    },
  };
}

function saleDb(line = rxLine(null)) {
  return {
    pharmacyBranchAssignment: {
      findFirst: vi.fn().mockResolvedValue({ branchId: scope.branchId }),
    },
    pharmacyClinicalBranchAssignment: { findFirst: vi.fn().mockResolvedValue(null) },
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    // No pharmacist has signed the RX-03 review of this sale line.
    pharmacyPharmacistReviewDecision: { findFirst: vi.fn().mockResolvedValue(null) },
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    pharmacyDailyClose: { findFirst: vi.fn().mockResolvedValue(null) },
    pharmacyMoneyIdempotencyKey: {
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn(),
    },
    pharmacySale: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'sale-1',
        status: 'OPEN',
        lines: [line],
        tenders: [],
      }),
      update: vi.fn(),
    },
    pharmacyTender: { create: vi.fn() },
    pharmacySaleEvent: { create: vi.fn() },
    pharmacyDrawerMovement: { create: vi.fn() },
    camera: { findFirst: vi.fn() },
  };
}

describe('DEV-629: the server refuses to sell an Rx line with no prescription', () => {
  const refusals = [
    [
      'no prescription',
      null,
      { name: 'PharmacyRxReferenceError', reason: 'PRESCRIPTION_REQUIRED' },
    ],
    [
      'an attached prescription no pharmacist signed',
      'rx-line-1',
      { name: 'PharmacyDispensingError', code: 'PHARMACIST_APPROVAL_REQUIRED' },
    ],
  ] as const;

  it('refuses a completing card tender before charging when the payer lost branch admission', async () => {
    const line = rxLine('rx-line-1');
    const db = saleDb(line);
    db.pharmacyPharmacistReviewDecision.findFirst.mockResolvedValue({ id: 'signed' });
    db.pharmacyBranchAssignment.findFirst.mockResolvedValue(null);
    const adapter = { name: 'CERTIFIED_TEST_PROVIDER', certified: true, execute: vi.fn() };
    const input = {
      saleId: 'sale-1',
      deviceId: 'device-1',
      businessDate: new Date('2026-11-03T00:00:00Z'),
      type: 'CARD' as const,
      amountMinor: 100,
      idempotencyKey: 'revoked-branch-fill',
      adapter,
    };
    db.pharmacyMoneyIdempotencyKey.findUnique.mockResolvedValue({
      id: 'idem',
      commandType: 'tender',
      payloadHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      resultPayload: null,
    });
    const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
    await expect(
      applyPharmacyTender(db as never, scope, input, undefined, { prepaidPricingFrozen: true })
    ).rejects.toMatchObject(refusal);
    await expect(
      completePaidPharmacySale(
        db as never,
        scope,
        { id: 'sale-1', lines: [line], tenders: [] } as never,
        input
      )
    ).rejects.toMatchObject(refusal);
    expect(adapter.execute).not.toHaveBeenCalled();
    expect(db.pharmacyTender.create).not.toHaveBeenCalled();
    expect(db.pharmacySale.update).not.toHaveBeenCalled();
  });

  it.each(refusals)(
    'refuses the tender for %s before any payment, tender row, receipt or posting',
    async (_label, prescriptionLineId, refusal) => {
      const adapter = {
        name: 'CERTIFIED_TEST_PROVIDER',
        certified: true,
        execute: vi.fn().mockResolvedValue({ approved: true, providerRef: 'provider-1' }),
      };
      const input = {
        saleId: 'sale-1',
        deviceId: 'device-1',
        businessDate: new Date('2026-11-03T00:00:00.000Z'),
        type: 'CARD' as const,
        amountMinor: 100,
        idempotencyKey: 'rx-without-prescription',
        adapter,
      };
      const db = saleDb(rxLine(prescriptionLineId));
      db.pharmacyMoneyIdempotencyKey.findUnique.mockResolvedValue({
        id: 'idem-1',
        commandType: 'tender',
        payloadHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
        resultPayload: null,
      });
      const refused = applyPharmacyTender(db as never, scope, input);
      await expect(refused).rejects.toMatchObject(refusal);
      expect(adapter.execute).not.toHaveBeenCalled();
      expect(db.pharmacyTender.create).not.toHaveBeenCalled();
      expect(db.pharmacySale.update).not.toHaveBeenCalled();
      expect(db.pharmacySaleEvent.create).not.toHaveBeenCalled();
      expect(db.pharmacyDrawerMovement.create).not.toHaveBeenCalled();
      expect(postings.postTenderEntry).not.toHaveBeenCalled();
      expect(postings.postSaleLineEntry).not.toHaveBeenCalled();
    }
  );

  it.each(refusals)(
    'refuses completion for %s on every settlement path, before a receipt number is drawn',
    async (_label, prescriptionLineId, refusal) => {
      const line = rxLine(prescriptionLineId);
      const db = saleDb(line);
      await expect(
        completePaidPharmacySale(
          db as never,
          scope,
          { id: 'sale-1', lines: [line], tenders: [] } as never,
          { deviceId: 'device-1', businessDate: new Date('2026-11-03T00:00:00.000Z') }
        )
      ).rejects.toMatchObject(refusal);
      expect(batchSafety.assertSaleBatchesSellable).not.toHaveBeenCalled();
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.pharmacySale.update).not.toHaveBeenCalled();
    }
  );
});

describe('DEV-1021: the System Owner pays for a controlled line at any branch of the business', () => {
  const ownerScope = { ...scope, actorId: 'owner-1' };
  const systemOwner = {
    role: 'ADMIN',
    status: 'ACTIVE',
    organizationRole: { key: 'owner', isSystem: true, permissions: [] },
    permissionOverrides: [],
  };

  function controlledTender(amountMinor: number) {
    const base = rxLine(null);
    const line = {
      ...base,
      medicine: { ...base.medicine, productName: 'Tramadol 50mg', rx: false, controlled: true },
    };
    // No assignment row at this branch for anyone in these cases.
    const db = Object.assign(saleDb(line), {
      pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ id: scope.branchId }) },
      pharmacyAccountingPeriod: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    db.pharmacyBranchAssignment.findFirst.mockResolvedValue(null);
    // The provider is the first thing past every guard; reaching it proves admission.
    const charged = new Error('the provider was asked to charge');
    const adapter = {
      name: 'CERTIFIED_TEST_PROVIDER',
      certified: true,
      execute: vi.fn(async () => {
        throw charged;
      }),
    };
    const input = {
      saleId: 'sale-1',
      deviceId: 'device-1',
      businessDate: new Date('2026-11-03T00:00:00Z'),
      type: 'CARD' as const,
      amountMinor,
      idempotencyKey: `controlled-owner-${amountMinor}`,
      adapter,
    };
    db.pharmacyMoneyIdempotencyKey.findUnique.mockResolvedValue({
      id: 'idem',
      commandType: 'tender',
      payloadHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      resultPayload: null,
    });
    return { db, adapter, input, charged };
  }

  it('admits the System Owner with no assignment row outside a support session', async () => {
    const { db, adapter, input, charged } = controlledTender(100);
    db.user.findUnique.mockResolvedValue(systemOwner);
    await expect(
      applyPharmacyTender(db as never, ownerScope, input, undefined, {
        prepaidPricingFrozen: true,
        admission: { supportSession: false },
      } as never)
    ).rejects.toBe(charged);
    expect(adapter.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ['the System Owner in a support session', systemOwner, { supportSession: true }],
    ['the System Owner on a path that cannot rule out support', systemOwner, undefined],
    [
      'a clinical-only administrator',
      { ...systemOwner, organizationRole: null },
      { supportSession: false },
    ],
  ])('refuses %s before the provider is asked to charge', async (_case, member, admission) => {
    const { db, adapter, input } = controlledTender(100);
    db.user.findUnique.mockResolvedValue(member);
    db.pharmacyClinicalBranchAssignment.findFirst.mockResolvedValue({ branchId: scope.branchId });
    await expect(
      applyPharmacyTender(db as never, ownerScope, input, undefined, {
        prepaidPricingFrozen: true,
        admission,
      } as never)
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });
    expect(adapter.execute).not.toHaveBeenCalled();
    expect(db.pharmacyTender.create).not.toHaveBeenCalled();
  });
});

describe('DEV-1021: every payment, partial included, is admitted before any lease or charge', () => {
  const OUTSIDE = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };

  /** A payer with no assignment row, no clinical-only grant, and not the System Owner. */
  function unadmittedTender(line: ReturnType<typeof rxLine>, amountMinor: number) {
    const db = Object.assign(saleDb(line), {
      pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ id: scope.branchId }) },
      pharmacyAccountingPeriod: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    db.pharmacyPharmacistReviewDecision.findFirst.mockResolvedValue({ id: 'signed' });
    db.pharmacyBranchAssignment.findFirst.mockResolvedValue(null);
    const adapter = {
      name: 'CERTIFIED_TEST_PROVIDER',
      certified: true,
      execute: vi.fn().mockResolvedValue({ approved: true, providerRef: 'provider-1' }),
    };
    const input = {
      saleId: 'sale-1',
      deviceId: 'device-1',
      businessDate: new Date('2026-11-03T00:00:00Z'),
      type: 'CARD' as const,
      amountMinor,
      idempotencyKey: `unadmitted-${amountMinor}`,
      adapter,
    };
    db.pharmacyMoneyIdempotencyKey.findUnique.mockResolvedValue({
      id: 'idem',
      commandType: 'tender',
      payloadHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      resultPayload: null,
    });
    return { db, adapter, input };
  }

  function controlledLine() {
    const base = rxLine(null);
    return {
      ...base,
      medicine: { ...base.medicine, productName: 'Tramadol 50mg', rx: false, controlled: true },
    };
  }

  it.each([
    ['a partial', 40],
    ['the completing', 100],
  ])(
    'refuses %s payment on a prescription-referenced sale without clinical admission',
    async (_label, amountMinor) => {
      const { db, adapter, input } = unadmittedTender(rxLine('rx-line-1'), amountMinor);
      await expect(
        applyPharmacyTender(db as never, scope, input, undefined, {
          prepaidPricingFrozen: true,
          admission: { supportSession: false },
        } as never)
      ).rejects.toMatchObject(OUTSIDE);
      expect(adapter.execute).not.toHaveBeenCalled();
      expect(db.pharmacyTender.create).not.toHaveBeenCalled();
      expect(db.pharmacySale.update).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a partial', 40],
    ['the completing', 100],
  ])(
    'refuses %s payment on a sale with a controlled line without a full assignment',
    async (_label, amountMinor) => {
      const { db, adapter, input } = unadmittedTender(controlledLine(), amountMinor);
      await expect(
        applyPharmacyTender(db as never, scope, input, undefined, {
          prepaidPricingFrozen: true,
          admission: { supportSession: false },
        } as never)
      ).rejects.toMatchObject(OUTSIDE);
      expect(adapter.execute).not.toHaveBeenCalled();
      expect(db.pharmacyTender.create).not.toHaveBeenCalled();
      expect(db.pharmacySale.update).not.toHaveBeenCalled();
    }
  );
});
