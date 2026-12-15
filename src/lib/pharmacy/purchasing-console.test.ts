import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  listGoodsReceipts,
  listPurchaseReturns,
  listSupplierCredits,
  approversForReceivingBranch,
  purchasingWorkspace,
  type PurchasingReadBounds,
} from './purchasing-console';

it('projects owner solo approval eligibility for each branch and the organization separately', async () => {
  const db = {
    pharmacyBranch: { findMany: vi.fn().mockResolvedValue([{ id: 'solo' }, { id: 'staffed' }]) },
    pharmacyStockLocation: { findMany: vi.fn().mockResolvedValue([]) },
    medicine: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacySupplier: { findMany: vi.fn().mockResolvedValue([]) },
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
    user: {
      // The workspace reads live approval capability separately from procurement.
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'owner',
          name: 'Owner',
          email: 'owner@test.invalid',
          status: 'ACTIVE',
          role: 'ADMIN',
          organizationRole: {
            key: 'owner',
            isSystem: true,
            permissions: [{ capability: '*', effect: 'ALLOW' }],
          },
          permissionOverrides: [],
        },
      ]),
      findUnique: vi.fn().mockResolvedValue({
        status: 'ACTIVE',
        role: 'ADMIN',
        organizationRole: {
          key: 'owner',
          isSystem: true,
          permissions: [{ capability: '*', effect: 'ALLOW' }],
        },
        permissionOverrides: [],
      }),
      count: vi
        .fn()
        .mockImplementation(({ where }) =>
          where.OR?.[0]?.pharmacyBranchAssignments?.some?.branchId === 'solo' ? 0 : 1
        ),
    },
  };
  const workspace = await purchasingWorkspace(db as unknown as ScopedDb, {
    organizationId: 'org',
    actorId: 'owner',
  });
  expect(workspace.procurementApprovers).toEqual([
    {
      id: 'owner',
      name: 'Owner',
      email: 'owner@test.invalid',
      branchIds: ['solo', 'staffed'],
      soloOrganizationWide: false,
      soloBranchIds: ['solo'],
    },
  ]);
});

it('offers only procurement staff with approval capability, with approval DENY taking precedence', async () => {
  const users = ['buyer', 'approver', 'denied'].map((id) => ({
    id,
    name: id,
    email: `${id}@test.invalid`,
    status: 'ACTIVE',
    role: 'EMPLOYEE',
    organizationRole: {
      permissions: [
        { capability: 'pharmacy:procurement', effect: 'ALLOW' },
        ...(id === 'buyer'
          ? []
          : [{ capability: 'pharmacy:procurement-approve', effect: 'ALLOW' }]),
      ],
    },
    permissionOverrides:
      id === 'denied' ? [{ capability: 'pharmacy:procurement-approve', effect: 'DENY' }] : [],
  }));
  const db = {
    pharmacyBranch: { findMany: vi.fn().mockResolvedValue([{ id: 'assigned' }, { id: 'other' }]) },
    pharmacyBranchAssignment: {
      findMany: vi.fn().mockResolvedValue([{ branchId: 'assigned' }]),
    },
    pharmacyStockLocation: { findMany: vi.fn().mockResolvedValue([]) },
    medicine: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacySupplier: { findMany: vi.fn().mockResolvedValue([]) },
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
    user: {
      findMany: vi.fn().mockResolvedValue(users),
      findUnique: vi.fn(async ({ where }) => users.find((user) => user.id === where.id) ?? null),
    },
  };
  const workspace = await purchasingWorkspace(db as unknown as ScopedDb, {
    organizationId: 'org',
    actorId: 'receiver',
  });
  expect(workspace.procurementApprovers.map((user) => user.id)).toEqual(['approver']);
  expect(workspace.procurementApprovers[0]?.branchIds).toEqual(['assigned']);
  expect(db.pharmacyBranchAssignment.findMany).toHaveBeenCalledWith({
    where: { organizationId: 'org', userId: 'approver', active: true },
    select: { branchId: true },
  });
});

describe('goods-receiving approver list (DEV-277)', () => {
  const rights = (...caps: string[]) => ({
    permissions: caps.map((capability) => ({ capability, effect: 'ALLOW' })),
  });
  const person = (
    id: string,
    caps: string[],
    extra: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    id,
    name: id,
    email: `${id}@test.invalid`,
    status: 'ACTIVE',
    role: 'EMPLOYEE',
    organizationRole: rights(...caps),
    permissionOverrides: [],
    ...extra,
  });
  const both = ['pharmacy:procurement', 'pharmacy:procurement-approve'];

  async function build(users: Record<string, unknown>[], assignments: Record<string, string[]>) {
    const db = {
      pharmacyBranch: { findMany: vi.fn().mockResolvedValue([{ id: 'main' }, { id: 'north' }]) },
      pharmacyBranchAssignment: {
        findMany: vi.fn(async ({ where }) =>
          (assignments[where.userId] ?? []).map((branchId) => ({ branchId }))
        ),
      },
      pharmacyStockLocation: { findMany: vi.fn().mockResolvedValue([]) },
      medicine: { findMany: vi.fn().mockResolvedValue([]) },
      pharmacySupplier: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
      user: {
        findMany: vi.fn().mockResolvedValue(users),
        // The real lookup only finds ACTIVE users, as the server's own check does.
        findUnique: vi.fn(
          async ({ where }) =>
            users.find((user) => user.id === where.id && user.status === where.status) ??
            (where.status ? null : (users.find((user) => user.id === where.id) ?? null))
        ),
      },
    };
    const workspace = await purchasingWorkspace(db as unknown as ScopedDb, {
      organizationId: 'org',
      actorId: 'receiver',
    });
    return { workspace, db };
  }
  const offered = (workspace: Awaited<ReturnType<typeof build>>['workspace'], branch: string) =>
    approversForReceivingBranch(workspace.procurementApprovers, branch, 'receiver').map(
      (user) => user.id
    );

  it('does not offer someone who can only dispense, and does offer a holder of both rights', async () => {
    const { workspace } = await build(
      [
        person('dispenser', ['pharmacy:dispense']),
        person('buyer-only', ['pharmacy:procurement']),
        person('approver', both),
      ],
      { dispenser: ['main'], 'buyer-only': ['main'], approver: ['main'] }
    );
    expect(offered(workspace, 'main')).toEqual(['approver']);
    // The controlled-medicine witness list is unchanged: it still follows dispensing.
    expect(workspace.approvers.map((user) => user.id)).toContain('dispenser');
  });

  it('offers a person only at the branches they are assigned to', async () => {
    const { workspace } = await build([person('approver', both)], { approver: ['north'] });
    expect(offered(workspace, 'north')).toEqual(['approver']);
    expect(offered(workspace, 'main')).toEqual([]);
  });

  it('does not offer an inactive person', async () => {
    const { workspace } = await build([person('gone', both, { status: 'INACTIVE' })], {
      gone: ['main'],
    });
    expect(offered(workspace, 'main')).toEqual([]);
  });

  it('does not offer someone whose approval code is locked, until the lock ends', async () => {
    const lockedUntil = new Date(Date.now() + 10 * 60_000);
    const profile = (until: Date | null) => [
      { credentials: [{ id: 'cred-1', lockedUntil: until }] },
    ];
    const { workspace } = await build(
      [
        person('locked', both, { restaurantStaffProfiles: profile(lockedUntil) }),
        person('lapsed', both, { restaurantStaffProfiles: profile(new Date(Date.now() - 1000)) }),
        person('clean', both, { restaurantStaffProfiles: profile(null) }),
      ],
      { locked: ['main'], lapsed: ['main'], clean: ['main'] }
    );
    expect(offered(workspace, 'main')).toEqual(['lapsed', 'clean']);
  });

  it('never lists the person receiving, except a sole owner at a branch where they may approve alone', async () => {
    const { workspace } = await build([person('receiver', both), person('approver', both)], {
      receiver: ['main'],
      approver: ['main'],
    });
    expect(offered(workspace, 'main')).toEqual(['approver']);
  });

  it('offers the owner at every branch', async () => {
    const owner = person('owner', ['*'], {
      role: 'ADMIN',
      organizationRole: {
        key: 'owner',
        isSystem: true,
        permissions: [{ capability: '*', effect: 'ALLOW' }],
      },
    });
    const { workspace } = await build([owner], {});
    expect(offered(workspace, 'main')).toEqual(['owner']);
    expect(offered(workspace, 'north')).toEqual(['owner']);
  });

  describe('approversForReceivingBranch', () => {
    const people = [
      { id: 'a', name: 'A', email: 'a@x', branchIds: ['main'] },
      { id: 'b', name: 'B', email: 'b@x', branchIds: ['north'] },
      { id: 'me', name: 'Me', email: 'me@x', branchIds: ['main', 'north'] },
      { id: 'solo', name: 'Solo', email: 's@x', branchIds: ['main'], soloBranchIds: ['main'] },
    ];
    it('keeps the chosen branch only and drops the receiver', () => {
      expect(approversForReceivingBranch(people, 'main', 'me').map((p) => p.id)).toEqual([
        'a',
        'solo',
      ]);
      expect(approversForReceivingBranch(people, 'north', 'me').map((p) => p.id)).toEqual(['b']);
    });
    it('keeps the receiver only at a branch where they may approve alone', () => {
      expect(approversForReceivingBranch(people, 'main', 'solo').map((p) => p.id)).toEqual([
        'a',
        'me',
        'solo',
      ]);
      expect(approversForReceivingBranch(people, 'north', 'solo').map((p) => p.id)).toEqual([
        'b',
        'me',
      ]);
    });
  });
});

const scope = { organizationId: 'org_a', branchId: 'branch_a' };
// The receiving router passes its actor along with the branch scope.
const viewerScope = { ...scope, actorId: 'viewer' };
const from = new Date('2026-09-01T00:00:00.000Z');
const to = new Date('2026-09-03T23:59:59.999Z');
const row = (id: string) => ({
  ...scope,
  id,
  createdAt: from,
  receivedAt: from,
  lines: [],
  debitNotes: [],
  allocations: [],
});
function database(rows: ReturnType<typeof row>[] = []) {
  const findMany = vi.fn().mockResolvedValue(rows);
  return {
    findMany,
    db: {
      organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
      pharmacyPurchaseReturn: { findMany },
      pharmacySupplierCredit: { findMany },
    } as unknown as ScopedDb,
  };
}

describe('receipt reversal witness evidence', () => {
  it.each([true, false])(
    'requires a witness only with a purchase entry: %s',
    async (registered) => {
      const receipts = [
        {
          id: 'receipt',
          status: 'POSTED',
          qualifiedPersonUserId: 'original-witness',
          lines: [{ id: 'line', medicine: { controlled: true }, acceptedCanonicalUnits: 0 }],
        },
        { id: 'other', status: 'POSTED', lines: [{ id: 'other-line' }] },
      ];
      const movements = vi.fn().mockResolvedValue([
        { id: 'movement', idempotencyKey: 'pharmacy-receipt:line:quarantine' },
        { id: 'other-movement', idempotencyKey: 'pharmacy-receipt:other-line:accepted' },
      ]);
      const purchases = vi
        .fn()
        .mockResolvedValue([
          ...(registered ? [{ stockMovementId: 'movement' }] : []),
          { stockMovementId: 'other-movement' },
        ]);
      const db = {
        pharmacyGoodsReceipt: { findMany: vi.fn().mockResolvedValue(receipts) },
        pharmacyStockMovement: { findMany: movements },
        pharmacyControlledRegisterEntry: { findMany: purchases },
      } as unknown as ScopedDb;
      const result = await listGoodsReceipts(db, viewerScope);
      expect(result.map((receipt) => receipt.reversalRequiresWitness)).toEqual([registered, true]);
      expect(movements).toHaveBeenCalledWith({
        where: {
          organizationId: 'org_a',
          branchId: 'branch_a',
          idempotencyKey: {
            in: [
              'pharmacy-receipt:line:accepted',
              'pharmacy-receipt:line:quarantine',
              'pharmacy-receipt:other-line:accepted',
              'pharmacy-receipt:other-line:quarantine',
            ],
          },
        },
        select: { id: true, idempotencyKey: true },
      });
      expect(purchases).toHaveBeenCalledWith({
        where: {
          organizationId: 'org_a',
          branchId: 'branch_a',
          entryKind: 'PURCHASE',
          stockMovementId: { in: ['movement', 'other-movement'] },
        },
        select: { stockMovementId: true },
      });
    }
  );

  it('requires a witness when another actor posted the purchase movements', async () => {
    const receipts = [
      {
        id: 'receipt',
        status: 'POSTED',
        lines: [{ id: 'line', medicine: { controlled: true }, acceptedCanonicalUnits: 5 }],
      },
    ];
    const movements = vi.fn(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(
        [
          {
            id: 'movement',
            actorId: 'original-poster',
            idempotencyKey: 'pharmacy-receipt:line:accepted',
          },
        ].filter((movement) => !('actorId' in where) || where.actorId === movement.actorId)
      )
    );
    const purchases = vi.fn().mockResolvedValue([{ stockMovementId: 'movement' }]);
    const db = {
      pharmacyGoodsReceipt: { findMany: vi.fn().mockResolvedValue(receipts) },
      pharmacyStockMovement: { findMany: movements },
      pharmacyControlledRegisterEntry: { findMany: purchases },
    } as unknown as ScopedDb;
    const result = await listGoodsReceipts(db, viewerScope);
    expect(result.map((receipt) => receipt.reversalRequiresWitness)).toEqual([true]);
    expect(purchases).toHaveBeenCalledOnce();
  });
});

describe.each([
  ['returns', listPurchaseReturns, 'createdAt'],
  ['credits', listSupplierCredits, 'receivedAt'],
] as const)('bounded live %s reader', (_label, read, dateBasis) => {
  it('pins tenant, branch and inclusive dates before limiting a deterministic source query', async () => {
    const { db, findMany } = database([row('b'), row('a')]);
    const before = Date.now();
    const result = await read(db, scope, { from, to, page: { limit: 1 } });
    expect(findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { ...scope, [dateBasis]: { gte: from, lte: to } },
        orderBy: [{ [dateBasis]: 'desc' }, { id: 'desc' }],
        take: 2,
      })
    );
    expect(result).toMatchObject({
      rows: [{ id: 'b' }],
      coverage: 'partial',
      truncated: true,
      nextCursor: { at: from, id: 'b' },
      cap: { limit: 1, max: 100 },
      bounds: { from, to },
      dateBasis,
      snapshot: 'live',
    });
    expect(result.observedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(result.observedAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(result.rows).toHaveLength(1);
  });

  it('uses a date/id keyset with the same scope/range, without looking up the cursor row', async () => {
    const { db, findMany } = database([row('a')]);
    const after = { at: from, id: 'b' };
    const result = await read(db, scope, { from, to, page: { limit: 1, after } });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ...scope,
          [dateBasis]: { gte: from, lte: to },
          OR: [{ [dateBasis]: { lt: from } }, { [dateBasis]: from, id: { lt: 'b' } }],
        },
        take: 2,
      })
    );
    expect(result).toMatchObject({
      rows: [{ id: 'a' }],
      coverage: 'partial',
      truncated: false,
      nextCursor: null,
    });
  });

  it.each([0, 1])('reports exhausted first-page coverage for %i records', async (count) => {
    const { db } = database(count ? [row('a')] : []);
    const result = await read(db, scope, { page: { limit: 1 } });
    expect(result).toMatchObject({
      coverage: 'complete',
      truncated: false,
      nextCursor: null,
      bounds: { from: null, to: null },
      snapshot: 'live',
    });
    expect(result.rows).toHaveLength(count);
  });

  it('does not call an empty later page complete', async () => {
    const { db } = database();
    expect(
      await read(db, scope, { page: { after: { at: from, id: 'foreign-cursor' } } })
    ).toMatchObject({
      rows: [],
      coverage: 'partial',
      truncated: false,
      nextCursor: null,
      cap: { limit: 50, max: 100 },
    });
  });

  it('preserves legacy unpaginated arrays, with optional one-sided date bounds', async () => {
    const { db, findMany } = database([row('b'), row('a')]);
    const legacy = await read(db, scope);
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy.map((item) => item.id)).toEqual(['b', 'a']);
    expect(findMany.mock.calls[0]![0]).not.toHaveProperty('take');
    expect(Array.isArray(await read(db, scope, { from }))).toBe(true);
    expect(findMany.mock.lastCall![0].where[dateBasis]).toEqual({ gte: from, lte: undefined });
    await read(db, scope, { to });
    expect(findMany.mock.lastCall![0].where[dateBasis]).toEqual({ gte: undefined, lte: to });
  });

  it.each([
    { from: to, to: from },
    { from: new Date('invalid') },
    { page: { limit: 0 } },
    { page: { limit: 101 } },
    { page: { limit: 1.5 } },
    { page: { after: { at: from, id: '' } } },
  ])('rejects invalid bounds before reading: %j', async (options) => {
    const { db, findMany } = database();
    await expect(read(db, scope, options as PurchasingReadBounds)).rejects.toThrow();
    expect(findMany).not.toHaveBeenCalled();
  });
});

it('retains the legacy at clock for window preparation without claiming historical balances', async () => {
  const { db, findMany } = database();
  findMany.mockResolvedValue([{ ...row('a'), lines: [{ returnWindowEndsAt: to }] }]);
  const legacy = await listPurchaseReturns(db, scope, { at: from });
  expect(legacy[0]!.lines[0]!.daysToWindowEnd).toBe(2);
  const page = await listPurchaseReturns(db, scope, { at: from, page: {} });
  expect(page.snapshot).toBe('live');
  expect(page.observedAt.getTime()).toBeGreaterThan(to.getTime());
});
