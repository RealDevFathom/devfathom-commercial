// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PATCH } from '@/app/api/v1/tasks/[id]/route';
import { NextRequest } from 'next/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { projectsRouter } from './projects';

vi.mock('server-only', () => ({}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: () => null,
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
}));

const org = 'n14_' + randomUUID();
const user = org + '_user';
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const inTenant = <T>(run: (db: ScopedDb) => Promise<T>) => withTenantDb(org, run, { userId: user });
// Supply the synthetic API identity at the transport boundary. PATCH still
// performs its project checks, column move, and persistence against PostgreSQL.
vi.mock('@/lib/api-auth', () => ({
  withApiAuth:
    (
      _scope: string,
      handler: (actor: object, request: Request, ctx: object) => Promise<Response>
    ) =>
    (request: Request, ctx: object) =>
      inTenant((db) => handler({ db, userId: user, userRole: 'EMPLOYEE' }, request, ctx)),
}));

function caller(db: ScopedDb, role = 'EMPLOYEE') {
  return projectsRouter.createCaller({
    db,
    session: { user: { id: user, role, status: 'ACTIVE', organizationId: org } },
    organization: { id: org },
    entitlements: { organizationId: org, enabledModules: ['projects'] },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}
async function board(db: ScopedDb, role: 'MEMBER' | 'LEAD') {
  const project = await db.project.create({ data: { name: 'Fixture project', type: 'INTERNAL' } });
  await db.projectMember.create({ data: { projectId: project.id, userId: user, role } });
  const board = await db.board.create({ data: { name: 'Fixture board', projectId: project.id } });
  const column = await db.column.create({ data: { boardId: board.id, name: 'Todo', order: 0 } });
  return { project, board, column };
}
function task(db: ScopedDb, columnId: string, parentId?: string) {
  return db.task.create({
    data: { columnId, parentId, title: 'Fixture task', order: 0, createdById: user },
  });
}

describe.skipIf(!ownerUrl || !runtimeUrl)('N14 project task invariants', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl;
    for (const url of [ownerUrl, runtimeUrl]) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        const { rows } = await client.query(
          'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user'
        );
        expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      } finally {
        await client.end();
      }
    }
    await inTenant(async (db) => {
      await db.organization.create({
        data: { id: org, slug: org, legalName: 'N14 fixture', displayName: 'N14 fixture' },
      });
      await db.organizationDepartment.create({
        data: { organizationId: org, key: 'Engineering', name: 'Engineering' },
      });
      await db.user.create({
        data: {
          id: user,
          name: 'Fixture member',
          email: user + '@example.invalid',
          department: 'Engineering',
          title: 'Developer',
        },
      });
    });
  });
  it('counts one submission once and permits a distinct identical submission', async () => {
    const { project } = await inTenant((db) => board(db, 'MEMBER'));
    const input = {
      projectId: project.id,
      hours: 2,
      date: new Date(),
      idempotencyKey: randomUUID(),
    };
    const send = (key: string) =>
      inTenant((db) => caller(db).logTime({ ...input, idempotencyKey: key }));
    const [first, retry] = await Promise.all([
      send(input.idempotencyKey),
      send(input.idempotencyKey),
    ]);
    expect(retry.id).toBe(first.id);
    await send(randomUUID());
    expect(
      await inTenant((db) => caller(db).getTimeRollup({ projectId: project.id }))
    ).toMatchObject({ entryCount: 2, totalHours: 4 });
  });
  it('moves logged hours with a task and preserves them when its former project is deleted', async () => {
    await inTenant(async (db) => {
      const from = await board(db, 'LEAD'),
        to = await board(db, 'LEAD');
      const moved = await task(db, from.column.id);
      await caller(db).logTime({
        projectId: from.project.id,
        taskId: moved.id,
        hours: 3,
        date: new Date(),
        idempotencyKey: randomUUID(),
      });
      await caller(db).moveTask({ taskId: moved.id, targetColumnId: to.column.id, newOrder: 0 });
      expect(await caller(db).getTimeRollup({ projectId: to.project.id })).toMatchObject({
        entryCount: 1,
        totalHours: 3,
      });
      await db.project.delete({ where: { id: from.project.id } });
      expect(await caller(db).listTaskTime({ taskId: moved.id })).toMatchObject([
        { projectId: to.project.id },
      ]);
    });
  });
  it('rejects a stale time insert after its task has moved', async () => {
    const { source, moved } = await inTenant(async (db) => {
      const source = await board(db, 'MEMBER');
      const destination = await board(db, 'MEMBER');
      const moved = await task(db, source.column.id);
      await caller(db).moveTask({
        taskId: moved.id,
        targetColumnId: destination.column.id,
        newOrder: 0,
      });
      return { source, moved };
    });
    await expect(
      inTenant((db) =>
        db.timeEntry.create({
          data: {
            projectId: source.project.id,
            taskId: moved.id,
            userId: user,
            hours: 1,
            date: new Date(),
          },
        })
      )
    ).rejects.toThrow(/Time entry project must match its task/);
    expect(await inTenant((db) => caller(db).listTaskTime({ taskId: moved.id }))).toEqual([]);
  });
  it('also follows a move through the REST task handler', async () => {
    const { entryId, taskId, destination } = await inTenant(async (db) => {
      const source = await board(db, 'MEMBER');
      const destination = await board(db, 'MEMBER');
      const moved = await task(db, source.column.id);
      const entry = await caller(db).logTime({
        projectId: source.project.id,
        taskId: moved.id,
        hours: 1,
        date: new Date(),
        idempotencyKey: randomUUID(),
      });
      return { entryId: entry.id, taskId: moved.id, destination };
    });
    const response = await PATCH(
      new NextRequest('http://fixture.invalid/tasks/' + taskId, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ columnId: destination.column.id }),
      }),
      { params: Promise.resolve({ id: taskId }) }
    );
    expect(response.status).toBe(200);
    expect(await inTenant((db) => caller(db).listTaskTime({ taskId }))).toMatchObject([
      { id: entryId, projectId: destination.project.id },
    ]);
  });
  it('filters the parent, subtasks and both dependency directions by current membership', async () => {
    await inTenant(async (db) => {
      const visible = await board(db, 'LEAD'),
        other = await board(db, 'LEAD');
      const parent = await task(db, other.column.id);
      const root = await task(db, visible.column.id, parent.id);
      const child = await task(db, other.column.id, root.id);
      await db.taskBlocker.createMany({
        data: [
          { blockingTaskId: parent.id, blockedTaskId: root.id },
          { blockingTaskId: root.id, blockedTaskId: child.id },
        ],
      });
      expect(await caller(db).getTaskDetail({ id: root.id })).toMatchObject({
        parent: { id: parent.id },
        subtasks: [{ id: child.id }],
      });
      await db.projectMember.delete({
        where: { projectId_userId: { projectId: other.project.id, userId: user } },
      });
      expect(await caller(db).getTaskDetail({ id: root.id })).toMatchObject({
        parentId: null,
        parent: null,
        subtasks: [],
        blockedBy: [],
        blocking: [],
      });
      const result = await caller(db).getBoardWithTasks({ boardId: visible.board.id });
      expect(result?.columns[0]?.tasks[0]).toMatchObject({ parentId: null, blockedBy: [] });
    });
  });
  it('serializes a graph read with a concurrent move of its subtask', async () => {
    const f = await inTenant(async (db) => {
      const a = await board(db, 'LEAD'),
        b = await board(db, 'LEAD');
      const root = await task(db, a.column.id),
        child = await task(db, a.column.id, root.id);
      return { root, child, b };
    });
    await inTenant(async (db) => {
      expect((await caller(db).getTaskDetail({ id: f.root.id }))?.subtasks).toMatchObject([
        { id: f.child.id },
      ]);
      await expect(
        inTenant(async (writer) => {
          await writer.$executeRaw`SET LOCAL lock_timeout='250ms'`;
          await writer.task.update({
            where: { id: f.child.id },
            data: { columnId: f.b.column.id },
          });
        })
      ).rejects.toThrow(/lock timeout|canceling statement/i);
    });
    await inTenant((db) =>
      db.task.update({ where: { id: f.child.id }, data: { columnId: f.b.column.id } })
    );
  });
  it('waits for an in-flight move and evaluates the child in its committed project', async () => {
    const f = await inTenant(async (db) => {
      const source = await board(db, 'LEAD');
      const destination = await board(db, 'LEAD');
      const root = await task(db, source.column.id);
      const child = await task(db, source.column.id, root.id);
      await db.projectMember.delete({
        where: { projectId_userId: { projectId: destination.project.id, userId: user } },
      });
      return { root, child, destination };
    });
    const started = Promise.withResolvers<number>();
    let read: Promise<Awaited<ReturnType<ReturnType<typeof caller>['getTaskDetail']>>> | undefined;
    try {
      await inTenant(async (writer) => {
        await writer.task.update({
          where: { id: f.child.id },
          data: { columnId: f.destination.column.id },
        });
        read = inTenant(async (reader) => {
          const [row] = await reader.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          started.resolve(row!.pid);
          return caller(reader).getTaskDetail({ id: f.root.id });
        });
        const pid = await started.promise;
        await expect
          .poll(async () => {
            const [row] = await writer.$queryRaw<
              { waiting: boolean }[]
            >`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid}::int)) AS waiting`;
            return row?.waiting;
          })
          .toBe(true);
      });
    } finally {
      expect((await read)?.subtasks).toEqual([]);
    }
  });
  it('checks both endpoints of a dependency and all ancestors before changing the graph', async () => {
    await inTenant(async (db) => {
      const visible = await board(db, 'LEAD');
      const hidden = await board(db, 'LEAD');
      const ancestor = await task(db, hidden.column.id);
      const parent = await task(db, visible.column.id, ancestor.id);
      const root = await task(db, visible.column.id);
      const edge = await db.taskBlocker.create({
        data: { blockedTaskId: parent.id, blockingTaskId: ancestor.id },
      });
      await db.taskBlocker.create({
        data: { blockedTaskId: ancestor.id, blockingTaskId: root.id },
      });
      await db.projectMember.delete({
        where: { projectId_userId: { projectId: hidden.project.id, userId: user } },
      });
      await expect(
        caller(db).setTaskParent({ taskId: root.id, parentId: parent.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller(db).addBlocker({ blockedTaskId: root.id, blockingTaskId: parent.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(caller(db).removeBlocker({ id: edge.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });
  });
  it('uses the destination project to authorize edits and deletes after a bulk move', async () => {
    await inTenant(async (db) => {
      const source = await board(db, 'LEAD');
      const destination = await board(db, 'LEAD');
      const moved = await task(db, source.column.id);
      const entry = await caller(db).logTime({
        projectId: source.project.id,
        taskId: moved.id,
        hours: 1,
        date: new Date(),
        idempotencyKey: randomUUID(),
      });
      await caller(db).bulkMoveTasks({
        taskIds: [moved.id],
        targetColumnId: destination.column.id,
      });
      expect(await caller(db).getTimeRollup({ projectId: source.project.id })).toMatchObject({
        entryCount: 0,
        totalHours: 0,
      });
      await db.projectMember.delete({
        where: { projectId_userId: { projectId: destination.project.id, userId: user } },
      });
      await expect(caller(db).updateTimeEntry({ id: entry.id, hours: 3 })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(caller(db).deleteTimeEntry({ id: entry.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });
  });
  it('requires manage access to every task before bulk deletion', async () => {
    const f = await inTenant(async (db) => {
      const a = await board(db, 'LEAD'),
        b = await board(db, 'MEMBER');
      return [await task(db, a.column.id), await task(db, b.column.id)].map((t) => t.id);
    });
    await expect(
      inTenant((db) => caller(db).bulkDeleteTasks({ taskIds: f }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await inTenant((db) => db.task.count({ where: { id: { in: f } } }))).toBe(2);
    await inTenant((db) => caller(db, 'ADMIN').bulkDeleteTasks({ taskIds: f }));
  });
});
