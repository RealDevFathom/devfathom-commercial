// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { verticalForModuleKey } from '@/lib/module-catalog';
import { reviewsRouter } from './reviews';
import { router } from '../trpc';

vi.mock('../audit', () => ({
  annotateAudit: vi.fn(),
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
}));

const reviews = router({ reviews: reviewsRouter });
const org = 'test-org';
const user = { id: 'member', organizationId: org, role: 'HR', status: 'ACTIVE' };

function caller(session: { user: typeof user } | null, db: object, vertical = 'AGENCY') {
  return reviews.createCaller({
    db,
    session,
    entitlements: { organizationId: org, vertical, enabledModules: ['reviews'] },
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never).reviews;
}

const managementCalls = {
  createCycle: (c: ReturnType<typeof caller>) =>
    c.createCycle({ name: 'Winter', startDate: new Date(), endDate: new Date() }),
  listCycles: (c: ReturnType<typeof caller>) => c.listCycles(),
  closeCycle: (c: ReturnType<typeof caller>) => c.closeCycle({ id: 'cycle' }),
  reopenCycle: (c: ReturnType<typeof caller>) => c.reopenCycle({ id: 'cycle' }),
  addReview: (c: ReturnType<typeof caller>) =>
    c.addReview({ cycleId: 'cycle', subjectId: 'subject', reviewerId: 'member' }),
};
const allCalls = {
  ...managementCalls,
  submitReview: (c: ReturnType<typeof caller>) => c.submitReview({ id: 'review', rating: 3 }),
  listReviews: (c: ReturnType<typeof caller>) => c.listReviews(),
  myReviews: (c: ReturnType<typeof caller>) => c.myReviews(),
};
const userRecord = (effect: 'ALLOW' | 'DENY') => ({
  organizationRole: null,
  permissionOverrides: [{ capability: 'hr:access', effect }],
});

describe('reviews router refusals', () => {
  it.each(Object.entries(allCalls))(
    'refuses an unsigned caller to %s before data access',
    async (_name, call) => {
      const accessed = vi.fn(() => {
        throw new Error('Unexpected business data access');
      });
      await expect(call(caller(null, new Proxy({}, { get: accessed })))).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(accessed).not.toHaveBeenCalled();
    }
  );

  it.each(Object.entries(managementCalls))(
    'refuses %s to an HR member with an explicit deny',
    async (_name, call) => {
      const findUnique = vi.fn().mockResolvedValue(userRecord('DENY'));
      await expect(call(caller({ user }, { user: { findUnique } }))).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(findUnique).toHaveBeenCalledOnce();
    }
  );

  it.each(['missing', 'assigned-to-someone-else'])(
    'gives the same submit refusal for %s',
    async (id) => {
      const fixtures = [
        { id: 'assigned-to-someone-else', reviewerId: 'another-member', cycleId: 'cycle' },
      ];
      const findFirst = vi.fn(({ where }) => {
        expect(where).toMatchObject({ id, reviewerId: user.id });
        return (
          fixtures.find((row) => row.id === where.id && row.reviewerId === where.reviewerId) ?? null
        );
      });
      const db = { review: { findFirst }, $transaction: (fn: (tx: object) => unknown) => fn(db) };
      await expect(caller({ user }, db).submitReview({ id, rating: 3 })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Review not found.',
      });
      expect(findFirst).toHaveBeenCalledOnce();
    }
  );

  it('scopes pharmacy cycle headers, counts and both review participants to admitted branches', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const cycles = vi.fn().mockResolvedValue([]);
    const assignment = {
      some: expect.objectContaining({ branchId: { in: ['north'] }, active: true }),
    };
    const participant = expect.objectContaining({
      OR: [{ id: user.id }, { pharmacyBranchAssignments: assignment }],
    });
    const reviewScope = { subject: participant, reviewer: participant };
    const db = {
      review: { findMany },
      reviewCycle: { findMany: cycles },
      user: {
        findFirst: vi.fn().mockResolvedValue({ ...user, ...userRecord('ALLOW') }),
        findUnique: vi.fn().mockResolvedValue(userRecord('ALLOW')),
      },
      pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([{ branchId: 'north' }]) },
    };
    const c = caller({ user }, db, 'PHARMACY');
    await c.listCycles();
    expect(cycles).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          createdBy: participant,
        }),
        include: expect.objectContaining({
          _count: { select: { reviews: { where: expect.objectContaining(reviewScope) } } },
        }),
      })
    );
    await c.listReviews({ cycleId: 'cycle' });
    await c.myReviews();
    expect(findMany.mock.calls.map(([args]) => args.where)).toEqual([
      expect.objectContaining({ ...reviewScope, cycleId: 'cycle' }),
      expect.objectContaining({ ...reviewScope, reviewerId: user.id }),
      expect.objectContaining({ ...reviewScope, subjectId: user.id, status: 'SUBMITTED' }),
    ]);
  });
  it('keeps a pharmacy member with no admitted branches out of both participant lists', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const c = caller(
      { user },
      {
        user: { findFirst: vi.fn().mockResolvedValue(null) },
        pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([]) },
        review: { findMany },
      },
      'PHARMACY'
    );
    await c.myReviews();
    const empty = { organizationId: org, id: { in: [] } };
    expect(findMany.mock.calls.map(([query]) => query.where)).toEqual([
      { reviewerId: user.id, reviewer: empty, subject: empty },
      { subjectId: user.id, status: 'SUBMITTED', reviewer: empty, subject: empty },
    ]);
  });

  it.each(['', 'UNKNOWN', 'restaurant-core'])(
    'refuses an invalid review scope %j',
    async (vertical) => {
      const findMany = vi.fn();
      const c = caller({ user }, { review: { findMany } }, vertical);
      await expect(c.myReviews()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(findMany).not.toHaveBeenCalled();
    }
  );

  it('constrains restaurant participants to active primary or assigned branches', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const c = caller(
      { user },
      {
        user: { findUnique: vi.fn().mockResolvedValue(userRecord('DENY')) },
        restaurantStaffProfile: {
          findMany: vi.fn().mockResolvedValue([{ id: 'staff', primaryBranchId: 'north' }]),
        },
        restaurantBranchAssignment: { findMany: vi.fn().mockResolvedValue([]) },
        restaurantBranch: { findMany: vi.fn().mockResolvedValue([{ id: 'north' }]) },
        review: { findMany },
      },
      verticalForModuleKey('restaurant-core')!
    );
    const branch = { organizationId: org, active: true, id: { in: ['north'] } };
    const member = {
      organizationId: org,
      OR: [
        { id: user.id },
        { restaurantBranchAssignments: { some: { organizationId: org, branch } } },
        {
          restaurantStaffProfiles: {
            some: { organizationId: org, status: 'ACTIVE', primaryBranch: branch },
          },
        },
      ],
    };
    await c.listReviews();
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      subject: member,
      reviewer: member,
      OR: [{ reviewerId: user.id }, { subjectId: user.id, status: 'SUBMITTED' }],
    });
  });

  it('requires a shared active hotel property for each participant', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const c = caller({ user }, { review: { findMany } }, 'HOSPITALITY');
    const member = {
      organizationId: org,
      hotelPropertyAssignments: {
        some: {
          organizationId: org,
          active: true,
          property: {
            organizationId: org,
            active: true,
            assignments: { some: { organizationId: org, userId: user.id, active: true } },
          },
        },
      },
    };
    await c.myReviews();
    expect(findMany.mock.calls.map(([query]) => query.where)).toEqual([
      { reviewerId: user.id, subject: member, reviewer: member },
      { subjectId: user.id, status: 'SUBMITTED', subject: member, reviewer: member },
    ]);
  });
});
