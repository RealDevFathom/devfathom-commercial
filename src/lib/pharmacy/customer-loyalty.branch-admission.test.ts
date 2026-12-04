import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redeemSalePoints } from './customer-loyalty';
import { CounterBranchAdmissionError } from './counter-capability';

/**
 * DEV-1021: a points redemption is a payment. A partial one runs the same branch admission as
 * every other partial tender (`requirePrescriptionFillBranch`), not only when it completes the
 * sale: a controlled line needs an active full assignment or the System Owner outside a support
 * session; a prescription-referenced line needs clinical admission.
 */
vi.mock('server-only', () => ({}));
vi.mock('./finance-postings', () => ({ postSaleLineEntry: vi.fn(), postTenderEntry: vi.fn() }));
vi.mock('./counter-evidence', () => ({ requestCounterEvidence: vi.fn() }));
vi.mock('./sale-batch-safety', () => ({ assertSaleBatchesSellable: vi.fn(async () => new Map()) }));
vi.mock('./regulatory', async (original) => ({
  ...(await original<typeof import('./regulatory')>()),
  assertStoredPharmacyMayOperate: vi.fn(async () => undefined),
}));
// The Rx sale grant has its own suites; this file is about the branch.
vi.mock('./rx-sale-gate', () => ({ assertRxSaleAllowed: vi.fn(async () => undefined) }));

const scope = { organizationId: 'org-a', branchId: 'branch-a', actorId: 'actor-a' };
const input = {
  saleId: 'sale-a',
  points: 2,
  deviceId: 'device-a',
  businessDate: new Date('2026-10-08'),
  idempotencyKey: 'partial-a',
};

type Actor = { owner?: boolean; full?: boolean; clinicalOnlyAdmin?: boolean };

function fixture(kind: 'controlled' | 'prescription', actor: Actor) {
  const line = {
    id: 'line-a',
    ...scope,
    medicineId: 'medicine-a',
    presentationId: 'presentation-a',
    prescriptionLineId: kind === 'prescription' ? 'rx-line-a' : null,
    quantity: 1,
    canonicalUnits: 1,
    unitPriceMinor: 1000,
    grossMinor: 1000,
    discountMinor: 0,
    medicine: {
      organizationId: scope.organizationId,
      productName: 'Synthetic item',
      strengths: [],
      rx: kind === 'prescription',
      restricted: false,
      controlled: kind === 'controlled',
    },
    presentation: {
      organizationId: scope.organizationId,
      medicineId: 'medicine-a',
      presentation: 'Tablet',
    },
    allocations: [],
  };
  const sale = {
    id: input.saleId,
    ...scope,
    customerId: 'customer-a',
    status: 'OPEN',
    lines: [line],
    tenders: [],
  };
  const db = {
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'Asia/Karachi' }) },
    branchRegulatoryProfile: { findFirst: vi.fn().mockResolvedValue(null) },
    $queryRaw: vi.fn().mockResolvedValue([{ id: sale.id, patientId: 'patient-a' }]),
    user: {
      findUnique: vi.fn(async () =>
        actor.owner
          ? {
              role: 'ADMIN',
              status: 'ACTIVE',
              organizationRole: { key: 'owner', isSystem: true, permissions: [] },
              permissionOverrides: [],
            }
          : null
      ),
    },
    pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ id: scope.branchId }) },
    pharmacyBranchAssignment: {
      findFirst: vi.fn(async () => (actor.full ? { branchId: scope.branchId } : null)),
    },
    pharmacyClinicalBranchAssignment: {
      findFirst: vi.fn(async () => (actor.clinicalOnlyAdmin ? { branchId: scope.branchId } : null)),
    },
    pharmacySale: { findFirst: vi.fn().mockResolvedValue(sale), update: vi.fn() },
    pharmacyCustomer: {
      findFirst: vi
        .fn()
        .mockResolvedValue({ id: 'customer-a', patientId: 'patient-a', active: true }),
    },
    patientConsent: {
      findFirst: vi.fn().mockResolvedValue({ granted: true, revokedAt: null }),
      findMany: vi
        .fn()
        .mockResolvedValue([
          {
            channel: 'IN_PERSON',
            granted: true,
            revokedAt: null,
            recordedAt: new Date('2026-11-01T12:00:00Z'),
          },
        ]),
    },
    pharmacyTender: {
      create: vi.fn().mockResolvedValue({ id: 'tender-a', createdAt: new Date() }),
    },
    pharmacySaleEvent: { create: vi.fn() },
    pharmacyLoyaltyProgramVersion: { findFirst: vi.fn().mockResolvedValue(null) },
    pharmacyLoyaltyPointsEntry: {
      findUnique: vi.fn().mockResolvedValue(null),
      aggregate: vi.fn().mockResolvedValue({ _sum: { points: 10 } }),
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn(),
    },
  };
  return db;
}

const outside = { supportSession: false };
const support = { supportSession: true };

describe('a partial points redemption checks branch admission before any write', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['controlled', 'a member with no full assignment', {}, outside],
    ['controlled', 'a clinical-only administrator', { clinicalOnlyAdmin: true }, outside],
    ['controlled', 'the System Owner inside a support session', { owner: true }, support],
    ['controlled', 'the System Owner when the caller cannot tell', { owner: true }, undefined],
    ['prescription', 'a member with no assignment', {}, outside],
    ['prescription', 'the System Owner inside a support session', { owner: true }, support],
  ] as const)('refuses a %s sale for %s', async (kind, _who, actor: Actor, admission) => {
    const db = fixture(kind, actor);
    await expect(redeemSalePoints(db as never, scope, input, admission)).rejects.toBeInstanceOf(
      CounterBranchAdmissionError
    );
    expect(db.pharmacyTender.create).not.toHaveBeenCalled();
    expect(db.pharmacyLoyaltyPointsEntry.create).not.toHaveBeenCalled();
  });

  it.each([
    ['controlled', 'a member with a full assignment', { full: true }, support],
    ['controlled', 'the unassigned System Owner', { owner: true }, outside],
    ['prescription', 'a clinical-only administrator', { clinicalOnlyAdmin: true }, outside],
    ['prescription', 'the unassigned System Owner', { owner: true }, outside],
  ] as const)('admits a %s sale for %s', async (kind, _who, actor: Actor, admission) => {
    const db = fixture(kind, actor);
    await expect(redeemSalePoints(db as never, scope, input, admission)).resolves.toMatchObject({
      points: 2,
      amountMinor: 200,
      settled: false,
      receiptNumber: null,
    });
    expect(db.pharmacyTender.create).toHaveBeenCalledOnce();
  });
});
