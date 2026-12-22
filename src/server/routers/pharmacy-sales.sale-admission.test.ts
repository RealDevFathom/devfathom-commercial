import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-607: `create` and `addLine` admitted any member of the organization, so a cashier with
// no branch assignment (or a member with no counter capability) could open a bill and
// allocate stock that `counterCart` and `tender` then refused to show or settle. Bill
// creation and line allocation must use the same member, capability and branch-assignment
// gate as `counterCart`, and refuse before any sale or allocation write.
vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/pharmacy/sales', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/sales')>()),
  addSaleLine: vi.fn(),
  createSale: vi.fn(),
}));

vi.mock('@/lib/pharmacy/customer-loyalty', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/customer-loyalty')>()),
  linkCustomerToSale: vi.fn(),
}));

import { TRPCError } from '@trpc/server';
import { linkCustomerToSale } from '@/lib/pharmacy/customer-loyalty';
import { CounterApprovalDenied } from '@/lib/pharmacy/counter-line-approval';
import {
  COUNTER_UNKNOWN_ERROR_MESSAGE,
  counterSaleErrorMessage,
} from '@/lib/pharmacy/counter-messages';
import { PharmacyRxReferenceError } from '@/lib/pharmacy/rx-prescription-reference';
import { addSaleLine, createSale } from '@/lib/pharmacy/sales';
import { router, type TRPCContext } from '../trpc';
import { pharmacySalesRouter } from './pharmacy-sales';
import { type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import { withReachUser } from '../../../tests/helpers/sales-reach';

const app = router({ pharmacySales: pharmacySalesRouter });
const BRANCH = 'branch-main';
const OUTSIDE = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
const NO_CAPABILITY = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };

const line = {
  branchId: BRANCH,
  saleId: 'sale-1',
  medicineId: 'medicine-1',
  presentationId: 'presentation-1',
  packLevelId: 'pack-1',
  saleUnit: 'STRIP' as const,
  quantity: 2,
  canonicalUnitsPerSaleUnit: 10,
  idempotencyKey: 'counter:sale-1:medicine-1',
};

/** DEV-725: a counter bill names the device whose drawer takes its cash. */
const DEVICE = 'counter-device';

function fixture(options: {
  capabilities: string[];
  assignedBranches: string[];
  role?: 'ADMIN' | 'EMPLOYEE';
  /** OW3: who reaches which branch is decided by `branchReach`; an ADMIN role alone reaches none. */
  reach?: ReachKind;
  activeBranches?: string[];
}) {
  const activeBranches = options.activeBranches ?? [BRANCH];
  const db = {
    // DEV-631: a counter bill or line is refused while today's business day is closed.
    pharmacyDailyClose: { findFirst: vi.fn().mockResolvedValue(null) },
    pharmacySaleLine: { findFirst: vi.fn(async () => null) },
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(db)),
    $queryRaw: vi.fn().mockResolvedValue([]),
    pharmacyBranch: {
      // `assertInOrganization` asks by id; `counterBranches` lists (DEV-830).
      findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] } } }) =>
        where.id ? where.id.in.map((id) => ({ id })) : activeBranches.map((id) => ({ id }))
      ),
      findFirst: vi.fn(async () => ({ id: BRANCH })),
    },
    organization: { findUnique: vi.fn(async () => ({ currency: 'PKR', timezone: null })) },
    pharmacyBranchAssignment: {
      findMany: vi.fn(async () => options.assignedBranches.map((branchId) => ({ branchId }))),
    },
    user: withReachUser(
      {
        findUnique: vi.fn(async () => ({
          status: 'ACTIVE',
          organizationId: 'org-1',
          organizationRole: {
            permissions: options.capabilities.map((capability) => ({
              capability,
              effect: 'ALLOW',
            })),
          },
          permissionOverrides: [],
        })),
      },
      options.reach
    ),
    medicine: { findFirst: vi.fn(async () => null) },
  };
  const context = {
    db,
    entitlements: { organizationId: 'org-1', enabledModules: ['pharmacy-counter'], modules: [] },
    session: {
      expires: 'later',
      user: {
        id: 'cashier-1',
        role: options.role ?? 'EMPLOYEE',
        status: 'ACTIVE',
        organizationId: 'org-1',
      },
    },
    organization: { id: 'org-1', vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
  return { db, caller: app.createCaller(context).pharmacySales };
}

beforeEach(() => {
  vi.mocked(createSale).mockReset();
  vi.mocked(addSaleLine).mockReset();
  vi.mocked(linkCustomerToSale).mockReset();
});

describe('counter sale admission (DEV-607)', () => {
  it('refuses an unassigned cashier before a bill is created', async () => {
    const { db, caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [] });
    await expect(caller.create({ branchId: BRANCH, deviceId: DEVICE })).rejects.toMatchObject(
      OUTSIDE
    );
    expect(createSale).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('refuses an unassigned cashier before any stock is allocated', async () => {
    const { db, caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [] });
    await expect(caller.addLine(line)).rejects.toMatchObject(OUTSIDE);
    expect(addSaleLine).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a cashier assigned only to another branch', async () => {
    const { caller } = fixture({
      capabilities: ['pharmacy:counter'],
      assignedBranches: ['branch-other'],
    });
    await expect(caller.create({ branchId: BRANCH, deviceId: DEVICE })).rejects.toMatchObject(
      OUTSIDE
    );
    await expect(caller.addLine(line)).rejects.toMatchObject(OUTSIDE);
    expect(createSale).not.toHaveBeenCalled();
    expect(addSaleLine).not.toHaveBeenCalled();
  });

  it('gives create, addLine and counterCart the same answer for an unassigned cashier', async () => {
    const { caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [] });
    const refusals = await Promise.all([
      caller.create({ branchId: BRANCH, deviceId: DEVICE }).catch((error: unknown) => error),
      caller.addLine(line).catch((error: unknown) => error),
      caller.counterCart({ branchId: BRANCH, saleId: 'sale-1' }).catch((error: unknown) => error),
    ]);
    for (const refusal of refusals) expect(refusal).toMatchObject(OUTSIDE);
  });

  it.each([['pharmacy:procurement'], ['pharmacy:inventory'], ['reports:financial']])(
    'refuses an assigned member with only %s before any sale write',
    async (capability) => {
      const { db, caller } = fixture({ capabilities: [capability], assignedBranches: [BRANCH] });
      await expect(caller.create({ branchId: BRANCH, deviceId: DEVICE })).rejects.toMatchObject(
        NO_CAPABILITY
      );
      await expect(caller.addLine(line)).rejects.toMatchObject(NO_CAPABILITY);
      expect(createSale).not.toHaveBeenCalled();
      expect(addSaleLine).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    }
  );

  it('admits an assigned cashier to create a bill and add a line', async () => {
    const { caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [BRANCH] });
    vi.mocked(createSale).mockResolvedValue({ id: 'sale-1' } as never);
    vi.mocked(addSaleLine).mockResolvedValue({ line: { id: 'line-1' }, allocation: {} } as never);

    await expect(caller.create({ branchId: BRANCH, deviceId: DEVICE })).resolves.toEqual({
      id: 'sale-1',
    });
    await caller.addLine(line);

    const scope = { organizationId: 'org-1', branchId: BRANCH, actorId: 'cashier-1' };
    // DEV-725: the last argument is the drawer precondition, run inside createSale.
    expect(createSale).toHaveBeenCalledWith(expect.anything(), scope, false, expect.any(Function));
    expect(addSaleLine).toHaveBeenCalledOnce();
    expect(vi.mocked(addSaleLine).mock.calls[0]![1]).toEqual(scope);
  });

  // DEV-860: the counter shows only known or deliberate refusal copy for add-line. These
  // are the forms the router actually sends for a FEFO approval and a prescription
  // reference refusal, so the counter must keep their words, not the generic sentence.
  it.each([
    ['a FEFO batch approval', () => new CounterApprovalDenied('FEFO_OVERRIDE')],
    [
      'a prescription reference',
      () => new PharmacyRxReferenceError('PRESCRIPTION_PATIENT_MISMATCH'),
    ],
    ['a missing prescription', () => new PharmacyRxReferenceError('PRESCRIPTION_REQUIRED')],
  ] as const)('keeps the counter wording of %s refusal', async (_label, refusal) => {
    const { caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [BRANCH] });
    const domain = refusal();
    vi.mocked(addSaleLine).mockRejectedValue(domain);
    const error = await caller.addLine(line).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(TRPCError);
    const { code, message } = error as TRPCError;
    expect(code).not.toBe('INTERNAL_SERVER_ERROR');
    // As the counter receives it: the message plus `data.code`.
    const received = Object.assign(new Error(message), { data: { code } });
    expect(counterSaleErrorMessage(received)).toBe(domain.message);
    expect(counterSaleErrorMessage(received)).not.toBe(COUNTER_UNKNOWN_ERROR_MESSAGE);
  });

  it('keeps an unexpected add-line failure generic at the counter', async () => {
    const { caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [BRANCH] });
    vi.mocked(addSaleLine).mockRejectedValue(new Error('tenant org-2 row internal-id-9 failed'));
    const error = (await caller.addLine(line).catch((thrown: unknown) => thrown)) as TRPCError;
    expect(error.code).toBe('INTERNAL_SERVER_ERROR');
    const received = Object.assign(new Error(error.message), { data: { code: error.code } });
    expect(counterSaleErrorMessage(received)).toBe(COUNTER_UNKNOWN_ERROR_MESSAGE);
  });

  // OW3: role ADMIN alone no longer reaches an unassigned branch (it used to open a bill anywhere).
  it('refuses a mere organization administrator on a branch they are not assigned to', async () => {
    const { caller } = fixture({
      capabilities: ['pharmacy:counter'],
      assignedBranches: [],
      role: 'ADMIN',
      reach: 'admin',
    });
    await expect(caller.create({ branchId: BRANCH, deviceId: DEVICE })).rejects.toMatchObject(
      OUTSIDE
    );
    expect(createSale).not.toHaveBeenCalled();
  });

  it.each(['owner', 'holder'] as const)(
    'lets the %s open a bill on any active branch they are not assigned to',
    async (reach) => {
      const { caller } = fixture({
        capabilities: ['pharmacy:counter'],
        assignedBranches: [],
        role: reach === 'owner' ? 'ADMIN' : 'EMPLOYEE',
        reach,
      });
      vi.mocked(createSale).mockResolvedValue({ id: 'sale-1' } as never);
      await expect(caller.create({ branchId: BRANCH, deviceId: DEVICE })).resolves.toEqual({
        id: 'sale-1',
      });
      expect(createSale).toHaveBeenCalledOnce();
    }
  );
});

describe('DEV-830 counter branch scope (security scan F04)', () => {
  const link = { branchId: BRANCH, saleId: 'sale-1', patientId: 'patient-1', displayName: 'A' };

  it('refuses to link a customer on a branch the cashier is not assigned to', async () => {
    const { caller } = fixture({
      capabilities: ['pharmacy:counter'],
      assignedBranches: ['branch-other'],
    });
    await expect(caller.linkCustomer(link)).rejects.toMatchObject(OUTSIDE);
    expect(linkCustomerToSale).not.toHaveBeenCalled();
  });

  it('refuses to link a customer for a member without a counter capability', async () => {
    const { caller } = fixture({
      capabilities: ['pharmacy:inventory'],
      assignedBranches: [BRANCH],
    });
    await expect(caller.linkCustomer(link)).rejects.toMatchObject(NO_CAPABILITY);
    expect(linkCustomerToSale).not.toHaveBeenCalled();
  });

  it('links a customer for a cashier assigned to the branch', async () => {
    const { caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [BRANCH] });
    vi.mocked(linkCustomerToSale).mockResolvedValue({ linked: true } as never);
    await expect(caller.linkCustomer(link)).resolves.toEqual({ linked: true });
    expect(vi.mocked(linkCustomerToSale).mock.calls[0]![1]).toEqual({
      organizationId: 'org-1',
      branchId: BRANCH,
      actorId: 'cashier-1',
    });
  });

  it('#2397 passes the unlinked-bill requirement through the existing link gate', async () => {
    const { caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [BRANCH] });
    const request = { ...link, onlyIfUnlinked: true } as const;
    await caller.linkCustomer(request);
    expect(vi.mocked(linkCustomerToSale).mock.calls[0]![2]).toEqual(request);
  });

  it('lists only the branches a member is actively assigned to', async () => {
    const { db, caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [] });
    await caller.counterBranches();
    expect(db.pharmacyBranch.findMany.mock.calls.at(-1)![0].where).toEqual({
      organizationId: 'org-1',
      active: true,
      id: { in: [] },
    });
  });

  // DEV-860: an unassigned cashier lists no branch, so the counter must still say why.
  it('tells a member assigned to no active branch that the assignment is missing', async () => {
    const { caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [] });
    await expect(caller.counterBranches()).resolves.toMatchObject({
      branches: [],
      setupReason: 'BRANCH_NOT_ASSIGNED',
      canFixSetup: false,
    });
  });

  it('names no missing assignment once a member lists an assigned branch', async () => {
    const { db, caller } = fixture({ capabilities: ['pharmacy:counter'], assignedBranches: [] });
    db.pharmacyBranch.findMany.mockResolvedValueOnce([{ id: BRANCH }]);
    await expect(caller.counterBranches()).resolves.toMatchObject({
      branches: [{ id: BRANCH }],
      setupReason: null,
      canFixSetup: false,
    });
  });

  it('names no missing assignment for the owner with no branch set up', async () => {
    const { caller } = fixture({
      capabilities: ['pharmacy:counter'],
      assignedBranches: [],
      role: 'ADMIN',
      reach: 'owner',
      activeBranches: [],
    });
    await expect(caller.counterBranches()).resolves.toMatchObject({
      branches: [],
      setupReason: null,
      canFixSetup: true,
    });
  });

  // OW3: a mere administrator with no assignment is a member with a missing assignment.
  it('tells a mere administrator with no assignment that the assignment is missing', async () => {
    const { caller } = fixture({
      capabilities: ['pharmacy:counter'],
      assignedBranches: [],
      role: 'ADMIN',
      reach: 'admin',
      activeBranches: [],
    });
    await expect(caller.counterBranches()).resolves.toMatchObject({
      branches: [],
      setupReason: 'BRANCH_NOT_ASSIGNED',
      canFixSetup: false,
    });
  });

  it.each(['owner', 'holder'] as const)('lists every active branch for the %s', async (reach) => {
    const { db, caller } = fixture({
      capabilities: ['pharmacy:counter'],
      assignedBranches: [],
      role: 'ADMIN',
      reach,
    });
    await caller.counterBranches();
    expect(db.pharmacyBranch.findMany.mock.calls.at(-1)![0].where).toEqual({
      organizationId: 'org-1',
      active: true,
      id: { in: [BRANCH] },
    });
  });
});
