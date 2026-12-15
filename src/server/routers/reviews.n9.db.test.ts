// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { createTenantDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { reviewsRouter } from './reviews';

vi.mock('../audit', () => ({
  annotateAudit: vi.fn(),
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
}));

const ownerUrl = process.env.OWNER_DATABASE_URL;
const runtimeUrl = process.env.RUNTIME_DATABASE_URL;
const org = 'n9_' + randomUUID();
const hr = org + '_hr';
const deniedHr = org + '_denied';
const reviewer = org + '_reviewer';
const cycleId = org + '_cycle';
const reviewId = org + '_review';
const owner = new Client({ connectionString: ownerUrl });
const monitor = new Client({ connectionString: runtimeUrl });

function caller(id: string, scoped = createTenantDb(org, id), vertical = 'AGENCY') {
  return reviewsRouter.createCaller({
    db: scoped,
    session: {
      user: {
        id,
        organizationId: org,
        status: 'ACTIVE',
        role: id === reviewer ? 'EMPLOYEE' : 'HR',
      },
    },
    entitlements: { organizationId: org, vertical, enabledModules: ['reviews'] },
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

describe.skipIf(!ownerUrl || !runtimeUrl)(
  'review access and cycle transitions on PostgreSQL',
  () => {
    beforeAll(async () => {
      expect(process.env.DATABASE_URL).toBe(runtimeUrl);
      await Promise.all([owner.connect(), monitor.connect()]);
      const roles = await Promise.all(
        [owner, monitor].map(async (client) => {
          const { rows } = await client.query(
            'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
          );
          expect(rows[0]).toMatchObject({ rolsuper: false, rolbypassrls: false });
          return rows[0].current_user;
        })
      );
      expect(roles[0]).not.toBe(roles[1]);
      await owner.query("SELECT set_config('app.current_organization_id', $1, false)", [org]);
      await owner.query(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", "updatedAt")
      VALUES ($1, $1, 'Review tests', 'Review tests', now())`,
        [org]
      );
      await owner.query(
        `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
      VALUES ($1, $1, 'OPS', 'Operations', now())`,
        [org]
      );
      for (const id of [hr, deniedHr, reviewer]) {
        await owner.query(
          `INSERT INTO users (id, "organizationId", name, email, role, department, title, "updatedAt")
        VALUES ($1,$2,'Test member',$1 || '@example.test',$3,'OPS','Staff', now())`,
          [id, org, id === reviewer ? 'EMPLOYEE' : 'HR']
        );
      }
      await owner.query(
        `INSERT INTO user_permission_overrides
      (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
      VALUES ($1,$2,$1,'hr:access','DENY','Fixture',now())`,
        [deniedHr, org]
      );
    });

    afterAll(async () => {
      try {
        await owner.query('DELETE FROM reviews WHERE "organizationId" = $1', [org]);
        await owner.query('DELETE FROM review_cycles WHERE "organizationId" = $1', [org]);
        await owner.query('DELETE FROM organizations WHERE id = $1', [org]);
      } finally {
        await Promise.all([owner.end(), monitor.end(), db.$disconnect()]);
      }
    });

    it('checks the reviewer’s own branch access before assigning a draft', async () => {
      const scoped = createTenantDb(org, hr);
      const manager = caller(hr, scoped, 'PHARMACY');
      const cycle = await manager.createCycle({
        name: 'Branch assignments',
        startDate: new Date(0),
        endDate: new Date(1000),
      });
      const branches = await Promise.all(
        ['North', 'South'].map((name) =>
          scoped.pharmacyBranch.create({
            data: {
              name,
              code: name,
              city: 'Fixture',
              addressLine: 'Test street',
              provinceCode: 'PB',
            },
          })
        )
      );
      const [north, south] = branches.map(({ id }) => id);
      await scoped.pharmacyBranchAssignment.createMany({
        data: [
          { userId: hr, branchId: north },
          { userId: hr, branchId: south },
          { userId: reviewer, branchId: north },
          { userId: deniedHr, branchId: south },
        ],
      });
      const assignment = { cycleId: cycle.id, reviewerId: reviewer, subjectId: deniedHr };
      await expect(manager.addReview(assignment)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await scoped.review.count({ where: assignment })).toBe(0);
      await scoped.pharmacyBranchAssignment.create({ data: { userId: reviewer, branchId: south } });
      const draft = await manager.addReview(assignment);
      const employee = caller(reviewer, createTenantDb(org, reviewer), 'PHARMACY');
      await expect(employee.submitReview({ id: draft!.id, rating: 4 })).resolves.toMatchObject({
        status: 'SUBMITTED',
      });
    });

    it('keeps personal visibility after an explicit HR deny', async () => {
      const cycle = await caller(hr).createCycle({
        name: 'Visibility',
        startDate: new Date(0),
        endDate: new Date(1000),
      });
      const personal = await caller(hr).addReview({
        cycleId: cycle.id,
        subjectId: reviewer,
        reviewerId: deniedHr,
      });
      const other = await caller(hr).addReview({
        cycleId: cycle.id,
        subjectId: deniedHr,
        reviewerId: reviewer,
      });
      expect(
        (await caller(hr).listReviews({ cycleId: cycle.id })).map((row) => row.id).sort()
      ).toEqual([personal!.id, other!.id].sort());
      const scoped = createTenantDb(org, deniedHr);
      const guarded = new Proxy(scoped, {
        get(target, key) {
          if (key !== 'review') return Reflect.get(target, key);
          return {
            findMany(args: Prisma.ReviewFindManyArgs) {
              // Stop an unscoped query before it reaches the database.
              expect(args.where?.OR).toEqual([
                { reviewerId: deniedHr },
                { subjectId: deniedHr, status: 'SUBMITTED' },
              ]);
              return target.review.findMany(args);
            },
          };
        },
      });
      expect(
        (await caller(deniedHr, guarded).listReviews({ cycleId: cycle.id })).map((row) => row.id)
      ).toEqual([personal!.id]);
    });

    it.each(['assign', 'submit'] as const)(
      'serializes %s behind an uncommitted close',
      async (operation) => {
        const cycle = cycleId + operation;
        const review = reviewId + operation;
        await owner.query(
          `INSERT INTO review_cycles (id, "organizationId", name, "startDate", "endDate", "createdById", "updatedAt")
      VALUES ($1,$2,'Window',now(),now(),$3,now())`,
          [cycle, org, hr]
        );
        await owner.query(
          `INSERT INTO reviews (id, "organizationId", "cycleId", "subjectId", "reviewerId", "updatedAt")
      VALUES ($1,$2,$3,$4,$5,now())`,
          [review, org, cycle, hr, reviewer]
        );

        let competing: Promise<unknown> | undefined;
        let competingPid: number | undefined;
        let finished = false;
        try {
          await withTenantDb(org, async (closing) => {
            await caller(hr, closing).closeCycle({ id: cycle });
            competing = withTenantDb(org, async (tx) => {
              const [{ pid }] = await tx.$queryRaw<
                { pid: number }[]
              >`SELECT pg_backend_pid() AS pid`;
              competingPid = pid;
              // Both operations should refuse. Guard all review writes before dispatch.
              const guard = new Proxy(tx, {
                get(target, key) {
                  if (key === '$transaction')
                    return (run: (client: ScopedDb) => unknown) => run(guard);
                  if (key !== 'review') return Reflect.get(target, key);
                  return new Proxy(target.review, {
                    get(delegate, method) {
                      if (['createMany', 'update', 'updateMany'].includes(String(method)))
                        throw new Error('Cycle row must be locked before a review write');
                      return Reflect.get(delegate, method);
                    },
                  });
                },
              });
              return operation === 'assign'
                ? caller(hr, guard).addReview({
                    cycleId: cycle,
                    subjectId: hr,
                    reviewerId: deniedHr,
                  })
                : caller(reviewer, guard).submitReview({ id: review, rating: 4 });
            });
            // An early refusal or attempted write is a failure here. Wait for the
            // actual backend to queue on the uncommitted close before releasing it.
            await Promise.race([
              competing.then(() => {
                throw new Error('Unexpected write');
              }),
              waitForLock(),
            ]);
          });
          await expect(competing).rejects.toMatchObject({ code: 'BAD_REQUEST' });
          expect(
            (await owner.query('SELECT status FROM reviews WHERE "cycleId"=$1', [cycle])).rows
          ).toEqual([{ status: 'DRAFT' }]);
        } finally {
          finished = true;
          await competing?.catch(() => undefined);
        }

        async function waitForLock() {
          const until = Date.now() + 3000;
          while (!finished && Date.now() < until) {
            if (competingPid !== undefined) {
              const { rows } = await monitor.query(
                'SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',
                [competingPid]
              );
              if (rows[0]?.wait_event_type === 'Lock') return;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          if (!finished) throw new Error('Review operation did not wait for the cycle lock');
        }
      }
    );

    it('returns the first submission for concurrent retries and after close', async () => {
      const cycle = await caller(hr).createCycle({
        name: 'Retry',
        startDate: new Date(0),
        endDate: new Date(1000),
      });
      const draft = await caller(hr).addReview({
        cycleId: cycle.id,
        subjectId: hr,
        reviewerId: reviewer,
      });
      expect(draft).toBeTruthy();
      const submit = (rating: number) =>
        caller(reviewer).submitReview({ id: draft!.id, rating, comments: 'Rating ' + rating });
      const [first, retry] = await Promise.all([submit(3), submit(4)]);
      expect(first.status).toBe('SUBMITTED');
      expect(first.submittedAt).toBeInstanceOf(Date);
      expect([3, 4]).toContain(first.rating);
      expect(first.comments).toBe('Rating ' + first.rating);
      expect(retry).toEqual(first);
      await caller(hr).closeCycle({ id: cycle.id });
      const afterClose = await submit(5);
      expect(afterClose).toMatchObject({
        rating: first.rating,
        comments: first.comments,
        submittedAt: first.submittedAt,
        updatedAt: first.updatedAt,
      });
    });
  }
);
