import { memberOptionsProcedure } from './member-options';
import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { z } from 'zod';
import { captureServerEvent } from '@/lib/posthog-server';
import { hasModule } from '@/lib/entitlements';
import { router, protectedProcedure, assertModuleLicensed } from '../trpc';
import { TRPCError } from '@trpc/server';
import { logActivity } from '../activity';
import { emitEvent } from '@/lib/webhooks';
import { appUrl, templates } from '@/lib/email';
import { notify } from '@/lib/notifications';
import { lockProjectMembership } from '@/lib/projects/membership-lock';
import {
  TaskRuleError,
  assertAssigneesAreProjectMembers,
  assertReplyTargetInTask,
  eligibleColumnDefaultAssigneeIds,
} from '@/lib/projects/task-rules';
import {
  assertProjectAccess,
  assertBoardAccess,
  assertColumnAccess,
  assertTaskAccess,
} from '../authz';
import { assertInOrganization, workspaceId } from '../org-refs';
import { claimUploadOrThrow } from '../upload-claims';
import { PROJECT_DATE_ORDER_MESSAGE, projectDatesAreOrdered } from '@/lib/project-dates';

// Format a task due date for emails, e.g. "Fri, Jun 20 · 5:00 PM".
function formatDue(date: Date): string {
  return date.toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Run a shared task rule, answering a broken one as the BAD_REQUEST it always was. */
async function taskRule(check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (error instanceof TaskRuleError) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    }
    throw error;
  }
}

// Build the deep link to a task on its board.
function taskUrl(projectId: string, boardId: string, taskId: string): string {
  return `${appUrl()}/projects/${projectId}/board/${boardId}?task=${taskId}`;
}

// IMP-PROJ-01: TimeEntry.hours is Decimal(5,2) — Postgres accepts at most 999.99
// with two decimal places. Bound + refine the input here so an oversized or
// over-precise value fails as a clean validation error instead of a raw DB 500.
const hoursInput = z
  .number()
  .positive('Hours must be greater than 0')
  .max(999.99, 'Hours must be 999.99 or less')
  .refine((n) => Number(n.toFixed(2)) === n, 'Hours can have at most two decimal places');

// HTTP requests already own a tenant transaction. Direct callers also need one
// so that the row locks survive through authorization and the final read/write.
const transactionalProcedure = protectedProcedure.use(({ ctx, next }) =>
  ctx.db.$transaction(async (tx) => {
    const result = await next({ ctx: { ...ctx, db: tx as ScopedDb } });
    if (!result.ok) throw result.error;
    return result;
  })
);

async function lockTasks(db: ScopedDb, ids: string[]) {
  await db.$queryRaw`SELECT id FROM tasks WHERE id = ANY(${ids}) ORDER BY id FOR SHARE`;
}

// Discover the graph, lock tasks in stable order, then resolve membership using
// their current columns. Edges added during hydration are filtered against the
// same set, so a new neighbor can never borrow the root's authorization.
async function visibleGraphTasks(
  db: ScopedDb,
  user: { id: string; role?: string | null },
  roots: Prisma.Sql
) {
  const locked = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    WITH roots AS (${roots}), neighbors AS (
      SELECT id FROM roots
      UNION ALL SELECT "parentId" FROM roots
      UNION ALL SELECT id FROM tasks WHERE "parentId" IN (SELECT id FROM roots)
      UNION ALL SELECT "blockingTaskId" FROM task_blockers WHERE "blockedTaskId" IN (SELECT id FROM roots)
      UNION ALL SELECT "blockedTaskId" FROM task_blockers WHERE "blockingTaskId" IN (SELECT id FROM roots)
    )
    SELECT id FROM tasks WHERE id IN (SELECT * FROM neighbors) ORDER BY id FOR SHARE
  `);
  const ids = locked.map((row) => row.id);
  if (user.role === 'ADMIN') return new Set(ids);
  const visible = await db.task.findMany({
    where: {
      id: { in: ids },
      column: { board: { project: { members: { some: { userId: user.id } } } } },
    },
    select: { id: true },
  });
  return new Set(visible.map((row) => row.id));
}

export const projectsRouter = router({
  memberOptions: memberOptionsProcedure,
  getAll: protectedProcedure.query(async ({ ctx }) => {
    const isAdmin = ctx.session.user.role === 'ADMIN';
    const userId = ctx.session.user.id;

    const clients = hasModule(ctx.entitlements, 'clients');
    const projects = await ctx.db.project.findMany({
      where: isAdmin ? {} : { members: { some: { userId } } },
      include: {
        client: clients && { select: { id: true, name: true, logo: true } },
        members: {
          include: {
            user: { select: { id: true, name: true, avatar: true, title: true } },
          },
        },
        // Milestone completion + due dates power the list's progress bars and
        // deadline-urgency signals (computed client-side; cheap, few per project).
        milestones: { select: { completedAt: true, dueDate: true } },
        _count: { select: { boards: true, milestones: true, files: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return projects.map((p) => ({
      ...p,
      clientId: clients ? p.clientId : null,
      client: clients ? p.client : null,
    }));
  }),

  create: protectedProcedure
    .input(
      z
        .object({
          name: z.string().min(1, 'Project name is required'),
          description: z.string().optional(),
          type: z.enum(['CLIENT', 'INTERNAL']),
          status: z.enum(['ACTIVE', 'IN_DEVELOPMENT', 'ON_HOLD']).default('ACTIVE'),
          clientId: z.string().optional(),
          startDate: z.date().optional(),
          endDate: z.date().optional(),
          techStack: z.array(z.string()).default([]),
          memberIds: z.array(z.string()).default([]),
          createDefaultBoard: z.boolean().default(true),
        })
        .refine((data) => projectDatesAreOrdered(data.startDate, data.endDate), {
          message: PROJECT_DATE_ORDER_MESSAGE,
          path: ['endDate'],
        })
    )
    .mutation(async ({ ctx, input }) => {
      const { memberIds, createDefaultBoard, ...projectData } = input;

      // Always include creator as a member
      const allMemberIds = [...new Set([ctx.session.user.id, ...memberIds])];
      const orgId = workspaceId(ctx);
      if (projectData.clientId) assertModuleLicensed(ctx, 'clients');
      await assertInOrganization(ctx.db.user, orgId, allMemberIds);
      await assertInOrganization(ctx.db.client, orgId, [projectData.clientId]);

      const project = await ctx.db.project.create({
        data: {
          ...projectData,
          clientId: projectData.clientId || null,
          members: {
            create: allMemberIds.map((userId, i) => ({
              userId,
              role: i === 0 ? 'LEAD' : 'MEMBER',
            })),
          },
          ...(createDefaultBoard
            ? {
                boards: {
                  create: {
                    name: `${projectData.name} Board`,
                    columns: {
                      create: ['Backlog', 'To Do', 'In Progress', 'Review', 'Done'].map(
                        (name, order) => ({ name, order })
                      ),
                    },
                    labels: {
                      create: [
                        { name: 'Bug', color: '#EF4444' },
                        { name: 'Feature', color: '#2563EB' },
                        { name: 'Enhancement', color: '#0EA5E9' },
                        { name: 'Design', color: '#F59E0B' },
                        { name: 'Urgent', color: '#DC2626' },
                      ],
                    },
                  },
                },
              }
            : {}),
        },
      });

      logActivity(ctx.db, ctx.session.user.id, {
        type: 'project_created',
        message: `created project ${project.name}`,
        entityType: 'Project',
        entityId: project.id,
      });

      await captureServerEvent('project_created', {
        project_id: project.id,
        project_type: input.type,
        member_count: allMemberIds.length,
        with_default_board: createDefaultBoard,
        organization_id: orgId,
      });

      return project;
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1).optional(),
        description: z.string().nullable().optional(),
        status: z
          .enum(['ACTIVE', 'IN_DEVELOPMENT', 'ON_HOLD', 'COMPLETED', 'CANCELLED'])
          .optional(),
        startDate: z.date().nullable().optional(),
        endDate: z.date().nullable().optional(),
        techStack: z.array(z.string()).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...data } = input;
      await assertProjectAccess(ctx, id);
      const project = await ctx.db.$transaction(async (tx) => {
        if (data.startDate !== undefined || data.endDate !== undefined) {
          // Lock before reading so concurrent partial edits validate against
          // the dates actually retained by this update.
          await tx.$queryRaw`SELECT id FROM projects WHERE id = ${id} FOR UPDATE`;
          const storedDates = await tx.project.findUniqueOrThrow({
            where: { id },
            select: { startDate: true, endDate: true },
          });
          const startDate = data.startDate === undefined ? storedDates.startDate : data.startDate;
          const endDate = data.endDate === undefined ? storedDates.endDate : data.endDate;
          if (!projectDatesAreOrdered(startDate, endDate)) {
            throw new TRPCError({ code: 'BAD_REQUEST', message: PROJECT_DATE_ORDER_MESSAGE });
          }
        }
        return tx.project.update({ where: { id }, data });
      });
      logActivity(ctx.db, ctx.session.user.id, {
        type: 'project_updated',
        message:
          input.status === 'COMPLETED'
            ? `marked project ${project.name} as completed`
            : `updated project ${project.name}`,
        entityType: 'Project',
        entityId: project.id,
      });
      return hasModule(ctx.entitlements, 'clients') ? project : { ...project, clientId: null };
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await assertProjectAccess(ctx, input.id, { manage: true });
      const project = await ctx.db.project.findUnique({
        where: { id: input.id },
        select: { name: true },
      });
      const deleted = await ctx.db.project.delete({ where: { id: input.id } });
      if (project) {
        logActivity(ctx.db, ctx.session.user.id, {
          type: 'project_deleted',
          message: `deleted project ${project.name}`,
        });
      }
      return hasModule(ctx.entitlements, 'clients') ? deleted : { ...deleted, clientId: null };
    }),

  // ============ PROJECT MEMBERS ============

  /**
   * Add a team member to an existing project.
   * Only the project LEAD or an ADMIN may add members.
   */
  addMember: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        userId: z.string(),
        role: z.enum(['LEAD', 'MEMBER']).default('MEMBER'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const isAdmin = ctx.session.user.role === 'ADMIN';
      await assertInOrganization(ctx.db.user, workspaceId(ctx), [input.userId]);

      const membership = await ctx.db.$transaction(async (tx) => {
        await lockProjectMembership(tx, input.projectId);

        const [callerMembership, target, leadCount] = await Promise.all([
          tx.projectMember.findUnique({
            where: {
              projectId_userId: { projectId: input.projectId, userId: ctx.session.user.id },
            },
          }),
          tx.projectMember.findUnique({
            where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
          }),
          tx.projectMember.count({ where: { projectId: input.projectId, role: 'LEAD' } }),
        ]);
        if (!isAdmin && callerMembership?.role !== 'LEAD') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the project lead or an admin can add members.',
          });
        }
        if (target?.role === 'LEAD' && input.role === 'MEMBER' && leadCount <= 1) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Cannot demote the last lead. Promote another member to lead first.',
          });
        }

        // Idempotent — if already a member, update the role while holding the invariant lock.
        return tx.projectMember.upsert({
          where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
          create: { projectId: input.projectId, userId: input.userId, role: input.role },
          update: { role: input.role },
        });
      });
      const [project, targetUser] = await Promise.all([
        ctx.db.project.findUnique({ where: { id: input.projectId }, select: { name: true } }),
        ctx.db.user.findUnique({ where: { id: input.userId }, select: { name: true } }),
      ]);
      if (project && targetUser) {
        logActivity(ctx.db, ctx.session.user.id, {
          type: 'project_member_added',
          message: `added ${targetUser.name} to ${project.name}`,
          entityType: 'Project',
          entityId: input.projectId,
        });
      }
      return membership;
    }),

  /**
   * Remove a member from a project.
   * Rules:
   * - Project LEAD or ADMIN can remove anyone
   * - A member can remove themselves
   * - Cannot remove the last remaining LEAD
   */
  removeMember: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        userId: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const isAdmin = ctx.session.user.role === 'ADMIN';
      const isSelf = input.userId === ctx.session.user.id;

      await ctx.db.$transaction(async (tx) => {
        await lockProjectMembership(tx, input.projectId);

        const [target, callerMembership, leadCount] = await Promise.all([
          tx.projectMember.findUnique({
            where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
          }),
          tx.projectMember.findUnique({
            where: {
              projectId_userId: { projectId: input.projectId, userId: ctx.session.user.id },
            },
          }),
          tx.projectMember.count({
            where: { projectId: input.projectId, role: 'LEAD' },
          }),
        ]);

        if (!target)
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Member not on this project.' });

        const callerIsLead = callerMembership?.role === 'LEAD';
        if (!isAdmin && !callerIsLead && !isSelf) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the project lead or an admin can remove other members.',
          });
        }

        if (target.role === 'LEAD' && leadCount <= 1) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Cannot remove the last lead. Promote another member to lead first.',
          });
        }

        await tx.projectMember.delete({
          where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
        });
      });
      const [project, targetUser] = await Promise.all([
        ctx.db.project.findUnique({ where: { id: input.projectId }, select: { name: true } }),
        ctx.db.user.findUnique({ where: { id: input.userId }, select: { name: true } }),
      ]);
      if (project && targetUser) {
        logActivity(ctx.db, ctx.session.user.id, {
          type: 'project_member_removed',
          message: isSelf
            ? `left project ${project.name}`
            : `removed ${targetUser.name} from ${project.name}`,
          entityType: 'Project',
          entityId: input.projectId,
        });
      }
      return { success: true };
    }),

  /**
   * Promote / demote a member between LEAD and MEMBER.
   * Only an existing LEAD or ADMIN can change roles.
   */
  setMemberRole: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        userId: z.string(),
        role: z.enum(['LEAD', 'MEMBER']),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const isAdmin = ctx.session.user.role === 'ADMIN';
      return ctx.db.$transaction(async (tx) => {
        await lockProjectMembership(tx, input.projectId);

        const callerMembership = await tx.projectMember.findUnique({
          where: {
            projectId_userId: { projectId: input.projectId, userId: ctx.session.user.id },
          },
        });
        if (!isAdmin && callerMembership?.role !== 'LEAD') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the project lead or an admin can change roles.',
          });
        }

        // Block demoting the last lead
        if (input.role === 'MEMBER') {
          const leadCount = await tx.projectMember.count({
            where: { projectId: input.projectId, role: 'LEAD' },
          });
          const target = await tx.projectMember.findUnique({
            where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
          });
          if (target?.role === 'LEAD' && leadCount <= 1) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Cannot demote the last lead. Promote another member first.',
            });
          }
        }

        return tx.projectMember.update({
          where: { projectId_userId: { projectId: input.projectId, userId: input.userId } },
          data: { role: input.role },
        });
      });
    }),

  getById: protectedProcedure.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
    await assertProjectAccess(ctx, input.id);
    const clients = hasModule(ctx.entitlements, 'clients');
    const project = await ctx.db.project.findUnique({
      where: { id: input.id },
      include: {
        client: clients && { select: { name: true, website: true } },
        members: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                avatar: true,
                title: true,
              },
            },
          },
        },
        boards: {
          include: {
            columns: {
              orderBy: { order: 'asc' },
              include: { _count: { select: { tasks: true } } },
            },
          },
        },
        milestones: { orderBy: { dueDate: 'asc' } },
        files: {
          include: { uploadedBy: { select: { id: true, name: true } } },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    return (
      project && {
        ...project,
        clientId: clients ? project.clientId : null,
        client: clients ? project.client : null,
      }
    );
  }),

  getBoardWithTasks: transactionalProcedure
    .input(z.object({ boardId: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertBoardAccess(ctx, input.boardId);
      const visible = await visibleGraphTasks(
        ctx.db,
        ctx.session.user,
        Prisma.sql`
        SELECT t.id,t."parentId" FROM tasks t JOIN columns c ON c.id=t."columnId" WHERE c."boardId"=${input.boardId}
      `
      );
      const board = await ctx.db.board.findUnique({
        where: { id: input.boardId },
        include: {
          project: {
            select: {
              id: true,
              name: true,
              members: {
                include: {
                  user: { select: { id: true, name: true, avatar: true, title: true } },
                },
              },
            },
          },
          labels: true,
          columns: {
            orderBy: { order: 'asc' },
            include: {
              // Owners of the column — auto-assigned to any task entering it
              defaultAssignees: {
                include: {
                  user: { select: { id: true, name: true, avatar: true, title: true } },
                },
              },
              tasks: {
                orderBy: { order: 'asc' },
                include: {
                  assignees: {
                    include: { user: { select: { id: true, name: true, avatar: true } } },
                  },
                  labels: { include: { label: true } },
                  checklists: {
                    include: { items: { select: { completed: true } } },
                  },
                  // IMP-PROJ-06: each blocker's blocking-task column name so the
                  // card can show a "blocked" badge when any blocker is still
                  // open (its blocking task isn't in a done column).
                  blockedBy: {
                    select: {
                      blockingTask: { select: { id: true, column: { select: { name: true } } } },
                    },
                  },
                  _count: { select: { comments: true, attachments: true, checklists: true } },
                },
              },
            },
          },
        },
      });
      if (!board) return null;
      for (const column of board.columns) {
        column.tasks = column.tasks.filter((task) => visible.has(task.id));
        for (const task of column.tasks) {
          if (task.parentId && !visible.has(task.parentId)) task.parentId = null;
          task.blockedBy = task.blockedBy.filter((edge) => visible.has(edge.blockingTask.id));
        }
      }
      return board;
    }),

  /**
   * Replace the set of default assignees ("owners") for a column.
   * When a task enters this column, each of these users is automatically
   * added to the task's assignees (additively, via skipDuplicates).
   * LEAD or ADMIN only.
   */
  setColumnDefaultAssignees: protectedProcedure
    .input(
      z.object({
        columnId: z.string(),
        userIds: z.array(z.string()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const isAdmin = ctx.session.user.role === 'ADMIN';

      // Look up the project via column → board → project for the permission check
      const column = await ctx.db.column.findUnique({
        where: { id: input.columnId },
        select: { board: { select: { projectId: true } } },
      });
      if (!column) throw new TRPCError({ code: 'NOT_FOUND' });

      if (!isAdmin) {
        const membership = await ctx.db.projectMember.findUnique({
          where: {
            projectId_userId: {
              projectId: column.board.projectId,
              userId: ctx.session.user.id,
            },
          },
        });
        if (membership?.role !== 'LEAD') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only the project lead or an admin can set column owners.',
          });
        }
      }

      await assertInOrganization(ctx.db.user, workspaceId(ctx), input.userIds);
      // Also verify all userIds are actual project members — can't assign
      // someone to a column if they aren't on the project.
      if (input.userIds.length > 0) {
        const memberCount = await ctx.db.projectMember.count({
          where: {
            projectId: column.board.projectId,
            userId: { in: input.userIds },
          },
        });
        if (memberCount !== input.userIds.length) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'All column owners must be members of the project.',
          });
        }
      }

      await ctx.db.$transaction([
        ctx.db.columnDefaultAssignee.deleteMany({
          where: { columnId: input.columnId },
        }),
        ...(input.userIds.length > 0
          ? [
              ctx.db.columnDefaultAssignee.createMany({
                data: input.userIds.map((userId) => ({ columnId: input.columnId, userId })),
                skipDuplicates: true,
              }),
            ]
          : []),
      ]);

      return { success: true };
    }),

  // ============ TASK MUTATIONS ============

  createTask: protectedProcedure
    .input(
      z.object({
        title: z.string().min(1),
        columnId: z.string(),
        description: z.string().optional(),
        priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).default('MEDIUM'),
        dueDate: z.date().optional(),
        assigneeIds: z.array(z.string()).default([]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertColumnAccess(ctx, input.columnId);
      // Verify user exists (handles stale sessions after DB reset)
      const user = await ctx.db.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { id: true, name: true },
      });
      if (!user)
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'Session expired. Please log out and log back in.',
        });

      // PROJ-05: assignees must exist AND be members of this column's project —
      // setColumnDefaultAssignees already enforces this, but createTask/
      // updateTaskAssignees did not, so an arbitrary or non-member id could be
      // assigned (and emailed) or trigger a raw FK 500.
      const col = await ctx.db.column.findUnique({
        where: { id: input.columnId },
        select: { board: { select: { projectId: true } } },
      });
      if (!col) throw new TRPCError({ code: 'NOT_FOUND' });
      const projectId = col.board.projectId;
      if (input.assigneeIds.length > 0) {
        const uniqueAssignees = [...new Set(input.assigneeIds)];
        await assertInOrganization(ctx.db.user, workspaceId(ctx), uniqueAssignees);
        await taskRule(() => assertAssigneesAreProjectMembers(ctx.db, projectId, uniqueAssignees));
      }

      const maxOrder = await ctx.db.task.aggregate({
        _max: { order: true },
        where: { columnId: input.columnId },
      });

      // Auto-add the column's default assignees to the new task. DEV-1055: only
      // those who may still work on the project, the same filter moveTask applies.
      const columnDefaults = await eligibleColumnDefaultAssigneeIds(
        ctx.db,
        input.columnId,
        projectId
      );
      const mergedAssignees = [...new Set([...input.assigneeIds, ...columnDefaults])];

      const task = await ctx.db.task.create({
        data: {
          title: input.title,
          description: input.description,
          columnId: input.columnId,
          order: (maxOrder._max.order ?? -1) + 1,
          priority: input.priority,
          dueDate: input.dueDate,
          createdById: user.id,
          assignees:
            mergedAssignees.length > 0
              ? { create: mergedAssignees.map((id) => ({ userId: id })) }
              : undefined,
        },
        include: {
          column: {
            select: {
              board: {
                select: { id: true, name: true, project: { select: { id: true, name: true } } },
              },
            },
          },
          assignees: { include: { user: { select: { id: true, name: true, avatar: true } } } },
          labels: { include: { label: true } },
          _count: { select: { comments: true, attachments: true, checklists: true } },
        },
      });
      const board = task.column.board;
      const projectName = board.project.name;
      logActivity(ctx.db, ctx.session.user.id, {
        type: 'task_created',
        message: `created task "${task.title}" in ${projectName}`,
        entityType: 'Task',
        entityId: task.id,
      });

      // Notify assignees added at creation (everyone except the creator).
      const newAssignees = mergedAssignees.filter((id) => id !== user.id);
      if (newAssignees.length > 0) {
        const url = taskUrl(board.project.id, board.id, task.id);
        const dueDate = task.dueDate ? formatDue(task.dueDate) : undefined;
        notify(ctx.db, newAssignees, {
          type: 'task_assigned',
          title: 'New task assigned',
          message: `${user.name} assigned you “${task.title}” in ${projectName}`,
          entityType: 'Task',
          entityId: task.id,
          email: (r) =>
            templates.taskAssigned({
              assigneeName: r.name,
              taskTitle: task.title,
              projectName,
              boardName: board.name,
              priority: task.priority,
              dueDate,
              assignedByName: user.name,
              description: task.description ?? undefined,
              url,
            }),
        });
      }

      // IMP-REST-03: outbound webhook for new tasks. Fire-and-forget — never
      // blocks or fails the create.
      emitEvent(ctx.db, ctx.entitlements, 'task.created', {
        taskId: task.id,
        title: task.title,
        columnId: task.columnId,
        projectId: board.project.id,
      });

      await captureServerEvent('task_created', {
        task_id: task.id,
        project_id: board.project.id,
        priority: task.priority,
        assignee_count: mergedAssignees.length,
        has_due_date: task.dueDate !== null,
      });

      return task;
    }),

  updateTask: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        title: z.string().min(1).optional(),
        description: z.string().nullable().optional(),
        priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
        dueDate: z.date().nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...data } = input;
      await assertTaskAccess(ctx, id);
      return ctx.db.task.update({
        where: { id },
        data,
      });
    }),

  deleteTask: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Deleting is destructive: project membership grants task access, but only
      // project leads and organization admins may manage (and therefore delete) it.
      await assertTaskAccess(ctx, input.id, { manage: true });
      return ctx.db.task.delete({ where: { id: input.id } });
    }),

  moveTask: protectedProcedure
    .input(
      z.object({
        taskId: z.string(),
        targetColumnId: z.string(),
        newOrder: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertTaskAccess(ctx, input.taskId);
      // Also verify access to the destination column's project (cross-board moves).
      await assertColumnAccess(ctx, input.targetColumnId);
      const task = await ctx.db.task.findUnique({
        where: { id: input.taskId },
        include: {
          column: { select: { name: true, board: { select: { projectId: true } } } },
        },
      });
      if (!task) throw new TRPCError({ code: 'NOT_FOUND' });

      const sourceColumnId = task.columnId;
      const isSameColumn = sourceColumnId === input.targetColumnId;

      await ctx.db.$transaction(async (tx) => {
        // Serialise concurrent reorders: lock both columns (sorted ids, so no
        // deadlock), then re-check the task has not moved since the access check.
        const lockIds = [...new Set([sourceColumnId, input.targetColumnId])].sort();
        await tx.$queryRaw`SELECT id FROM columns WHERE id = ANY(${lockIds}) ORDER BY id FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${input.taskId} FOR UPDATE`;
        await assertTaskAccess({ ...ctx, db: tx }, input.taskId);
        const current = await tx.task.findUnique({
          where: { id: input.taskId },
          select: { columnId: true },
        });
        if (!current) throw new TRPCError({ code: 'NOT_FOUND' });
        if (current.columnId !== sourceColumnId) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Task moved concurrently; retry' });
        }
        // PROJ-02: rebuild a contiguous 0..n order from the actual ordered list
        // rather than trusting `order` to be gap-free. Trello-imported boards (and
        // any column that has had a task deleted) can carry gaps, which broke the
        // previous range-arithmetic — a drag silently no-op'd or moved the wrong
        // slot. This also makes the client-sent index (PROJ-01) authoritative.
        const sourceList = await tx.task.findMany({
          where: { columnId: sourceColumnId },
          orderBy: { order: 'asc' },
          select: { id: true },
        });
        const sourceIds = sourceList.map((t) => t.id).filter((id) => id !== input.taskId);

        if (isSameColumn) {
          const index = Math.max(0, Math.min(input.newOrder, sourceIds.length));
          sourceIds.splice(index, 0, input.taskId);
          for (let i = 0; i < sourceIds.length; i++) {
            await tx.task.update({ where: { id: sourceIds[i] }, data: { order: i } });
          }
        } else {
          const targetColumn = await tx.column.findUnique({
            where: { id: input.targetColumnId },
            select: { board: { select: { projectId: true } } },
          });
          if (!targetColumn) throw new TRPCError({ code: 'NOT_FOUND' });

          // Renumber the source column with the moved task removed.
          for (let i = 0; i < sourceIds.length; i++) {
            await tx.task.update({ where: { id: sourceIds[i] }, data: { order: i } });
          }
          // Insert the moved task into the target column at the requested index.
          const targetList = await tx.task.findMany({
            where: { columnId: input.targetColumnId },
            orderBy: { order: 'asc' },
            select: { id: true },
          });
          const targetIds = targetList.map((t) => t.id);
          const index = Math.max(0, Math.min(input.newOrder, targetIds.length));
          targetIds.splice(index, 0, input.taskId);
          await tx.task.update({
            where: { id: input.taskId },
            data: { columnId: input.targetColumnId },
          });

          // A cross-project move must not leak the destination board through My
          // Tasks. Keep only admins and members of the destination project.
          if (task.column.board.projectId !== targetColumn.board.projectId) {
            await tx.taskAssignee.deleteMany({
              where: {
                taskId: input.taskId,
                user: {
                  role: { not: 'ADMIN' },
                  projectMembers: { none: { projectId: targetColumn.board.projectId } },
                },
              },
            });
          }

          for (let i = 0; i < targetIds.length; i++) {
            await tx.task.update({ where: { id: targetIds[i] }, data: { order: i } });
          }

          // Auto-assign the target column's default assignees (additive).
          const defaults = await eligibleColumnDefaultAssigneeIds(
            tx,
            input.targetColumnId,
            targetColumn.board.projectId
          );
          if (defaults.length > 0) {
            await tx.taskAssignee.createMany({
              data: defaults.map((userId) => ({ taskId: input.taskId, userId })),
              skipDuplicates: true, // already-assigned users become a no-op
            });
          }
        }
      });

      // Log completion when a task enters a "done" column (and wasn't already in
      // one). PROJ-07: match the same heuristic the board preview uses, not just a
      // column named exactly "Done" (covers Shipped/Complete/Closed/imported).
      const DONE_RE = /^(done|complete|completed|shipped|closed)$/i;
      const targetColumn = await ctx.db.column.findUnique({
        where: { id: input.targetColumnId },
        select: {
          name: true,
          board: { select: { project: { select: { id: true, name: true } } } },
        },
      });
      if (targetColumn && DONE_RE.test(targetColumn.name) && !DONE_RE.test(task.column.name)) {
        logActivity(ctx.db, ctx.session.user.id, {
          type: 'task_completed',
          message: `completed task "${task.title}" in ${targetColumn.board.project.name}`,
          entityType: 'Task',
          entityId: input.taskId,
        });
      }

      return { success: true };
    }),

  // IMP-PROJ-08: bulk-move the selected tasks to the end of a target column.
  // Access-checks the destination column AND every task, then renumbers the
  // destination column in a single transaction (avoids the per-task ordering
  // races that looping moveTask in parallel would create). Source columns are
  // left with order gaps, which the board read + moveTask tolerate (see PROJ-02).
  bulkMoveTasks: protectedProcedure
    .input(
      z.object({
        taskIds: z.array(z.string()).min(1),
        targetColumnId: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertColumnAccess(ctx, input.targetColumnId);
      for (const taskId of input.taskIds) {
        await assertTaskAccess(ctx, taskId);
      }

      await ctx.db.$transaction(async (tx) => {
        // Serialise against every other move: lock the destination and every
        // current source column in sorted-id order (same protocol as moveTask), then
        // re-check that no selected task changed column before the locks were held.
        const before = await tx.task.findMany({
          where: { id: { in: input.taskIds } },
          select: { id: true, columnId: true },
        });
        if (before.length !== new Set(input.taskIds).size) {
          throw new TRPCError({ code: 'NOT_FOUND' });
        }
        const lockIds = [
          ...new Set([input.targetColumnId, ...before.map((row) => row.columnId)]),
        ].sort();
        await tx.$queryRaw`SELECT id FROM columns WHERE id = ANY(${lockIds}) ORDER BY id FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ANY(${input.taskIds}) ORDER BY id FOR UPDATE`;
        for (const taskId of new Set(input.taskIds)) {
          await assertTaskAccess({ ...ctx, db: tx }, taskId);
        }
        const after = await tx.task.findMany({
          where: { id: { in: input.taskIds } },
          select: { id: true, columnId: true },
        });
        const beforeColumn = new Map(before.map((row) => [row.id, row.columnId]));
        if (
          after.length !== before.length ||
          after.some((row) => beforeColumn.get(row.id) !== row.columnId)
        ) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Tasks moved concurrently; retry' });
        }
        const targetColumn = await tx.column.findUnique({
          where: { id: input.targetColumnId },
          select: { board: { select: { projectId: true } } },
        });
        if (!targetColumn) throw new TRPCError({ code: 'NOT_FOUND' });

        const movedTasks = await tx.task.findMany({
          where: { id: { in: input.taskIds } },
          select: { id: true, column: { select: { board: { select: { projectId: true } } } } },
        });
        const crossProjectTaskIds = movedTasks
          .filter((task) => task.column.board.projectId !== targetColumn.board.projectId)
          .map((task) => task.id);

        const moving = new Set(input.taskIds);
        const targetList = await tx.task.findMany({
          where: { columnId: input.targetColumnId },
          orderBy: { order: 'asc' },
          select: { id: true },
        });
        // Existing (non-moving) tasks keep their relative order; moved tasks are
        // appended after them in the caller's selection order.
        const finalIds = [
          ...targetList.map((t) => t.id).filter((id) => !moving.has(id)),
          ...input.taskIds,
        ];

        for (const taskId of input.taskIds) {
          await tx.task.update({
            where: { id: taskId },
            data: { columnId: input.targetColumnId },
          });
        }

        // Moving a task must not preserve principals who cannot access its new
        // project. Apply this to every cross-project task in the bulk operation
        // before adding the destination column's authorized defaults.
        if (crossProjectTaskIds.length > 0) {
          await tx.taskAssignee.deleteMany({
            where: {
              taskId: { in: crossProjectTaskIds },
              user: {
                role: { not: 'ADMIN' },
                projectMembers: { none: { projectId: targetColumn.board.projectId } },
              },
            },
          });
        }

        for (let i = 0; i < finalIds.length; i++) {
          await tx.task.update({ where: { id: finalIds[i] }, data: { order: i } });
        }

        // Auto-assign the target column's default owners (additive), mirroring moveTask.
        const defaults = await eligibleColumnDefaultAssigneeIds(
          tx,
          input.targetColumnId,
          targetColumn.board.projectId
        );
        if (defaults.length > 0) {
          await tx.taskAssignee.createMany({
            data: input.taskIds.flatMap((taskId) => defaults.map((userId) => ({ taskId, userId }))),
            skipDuplicates: true,
          });
        }
      });

      return { success: true };
    }),

  // IMP-PROJ-08: bulk-delete the selected tasks (cascades to comments,
  // checklists, labels and assignees just like the single-task deleteTask).
  bulkDeleteTasks: transactionalProcedure
    .input(z.object({ taskIds: z.array(z.string()).min(1) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db
        .$queryRaw`SELECT id FROM tasks WHERE id = ANY(${input.taskIds}) ORDER BY id FOR UPDATE`;
      for (const taskId of new Set(input.taskIds)) {
        await assertTaskAccess(ctx, taskId, { manage: true });
      }
      await ctx.db.task.deleteMany({ where: { id: { in: input.taskIds } } });
      return { success: true };
    }),

  // ============ SUBTASKS & DEPENDENCIES (IMP-PROJ-06) ============

  // Set or clear a task's parent (the subtask relationship).
  // Validates: both tasks exist, live on the SAME board, parentId !== taskId,
  // and the proposed parent is NOT one of the task's own descendants (which
  // would create a subtask cycle). Access-checks both tasks.
  setTaskParent: transactionalProcedure
    .input(z.object({ taskId: z.string(), parentId: z.string().nullable() }))
    .mutation(async ({ ctx, input }) => {
      await lockTasks(ctx.db, input.parentId ? [input.taskId, input.parentId] : [input.taskId]);
      await assertTaskAccess(ctx, input.taskId);

      // Clearing the parent — no further validation needed.
      if (input.parentId === null) {
        await ctx.db.task.update({ where: { id: input.taskId }, data: { parentId: null } });
        return { success: true };
      }

      if (input.parentId === input.taskId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A task cannot be its own parent.' });
      }

      await assertTaskAccess(ctx, input.parentId);

      const [task, parent] = await Promise.all([
        ctx.db.task.findUnique({
          where: { id: input.taskId },
          select: { column: { select: { boardId: true } } },
        }),
        ctx.db.task.findUnique({
          where: { id: input.parentId },
          select: { column: { select: { boardId: true } } },
        }),
      ]);
      if (!task || !parent) throw new TRPCError({ code: 'NOT_FOUND', message: 'Task not found.' });
      if (task.column.boardId !== parent.column.boardId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'A subtask must be on the same board as its parent.',
        });
      }

      // Cycle guard: walk UP the ancestry chain from the proposed parent. Each
      // task has at most one parent, so this is a linear walk; if it ever reaches
      // the task itself, the proposed parent is one of the task's descendants.
      let cursor: string | null = input.parentId;
      const seen = new Set<string>();
      while (cursor) {
        if (cursor === input.taskId) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'That task is a subtask of this one — it cannot also be its parent.',
          });
        }
        if (seen.has(cursor)) break; // defensive: bail on any pre-existing loop
        seen.add(cursor);
        if (cursor !== input.parentId) {
          await lockTasks(ctx.db, [cursor]);
          await assertTaskAccess(ctx, cursor);
        }
        const ancestor: { parentId: string | null } | null = await ctx.db.task.findUnique({
          where: { id: cursor },
          select: { parentId: true },
        });
        cursor = ancestor?.parentId ?? null;
      }

      await ctx.db.task.update({
        where: { id: input.taskId },
        data: { parentId: input.parentId },
      });
      return { success: true };
    }),

  // Add a "blocked-by" dependency edge: blockingTask blocks blockedTask.
  // Rejects self-block, duplicates, and any edge that would close a cycle in the
  // blocking graph. Access-checks both tasks.
  addBlocker: transactionalProcedure
    .input(z.object({ blockedTaskId: z.string(), blockingTaskId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      if (input.blockedTaskId === input.blockingTaskId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A task cannot block itself.' });
      }
      await lockTasks(ctx.db, [input.blockedTaskId, input.blockingTaskId]);
      await assertTaskAccess(ctx, input.blockedTaskId);
      await assertTaskAccess(ctx, input.blockingTaskId);

      // Cycle guard: the new edge is blockingTask → blockedTask in the "blocks"
      // direction. It would close a loop iff blockedTask can ALREADY reach
      // blockingTask by following existing "blocks" edges (i.e. blockedTask
      // transitively blocks blockingTask). DFS forward from blockedTask: from a
      // node X, the tasks X blocks are the blockedTaskIds of edges whose
      // blockingTaskId === X.
      const visited = new Set<string>();
      let frontier = [input.blockedTaskId];
      while (frontier.length > 0) {
        const edges = await ctx.db.taskBlocker.findMany({
          where: { blockingTaskId: { in: frontier } },
          select: { blockedTaskId: true },
        });
        const next: string[] = [];
        for (const edge of edges) {
          if (edge.blockedTaskId === input.blockingTaskId) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'That dependency would create a dependency cycle.',
            });
          }
          if (!visited.has(edge.blockedTaskId)) {
            visited.add(edge.blockedTaskId);
            next.push(edge.blockedTaskId);
          }
        }
        if (next.length) {
          await lockTasks(ctx.db, next);
          for (const id of next) await assertTaskAccess(ctx, id);
        }
        frontier = next;
      }

      // Duplicate edges are guarded by the unique [blockedTaskId, blockingTaskId];
      // pre-check so we can surface a friendly message instead of a raw 500.
      const existing = await ctx.db.taskBlocker.findUnique({
        where: {
          blockedTaskId_blockingTaskId: {
            blockedTaskId: input.blockedTaskId,
            blockingTaskId: input.blockingTaskId,
          },
        },
        select: { id: true },
      });
      if (existing) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'That dependency already exists.' });
      }

      return ctx.db.taskBlocker.create({
        data: { blockedTaskId: input.blockedTaskId, blockingTaskId: input.blockingTaskId },
      });
    }),

  // Remove a dependency edge by id; access-checks via the blocked task's project.
  removeBlocker: transactionalProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const edge = await ctx.db.taskBlocker.findUnique({
        where: { id: input.id },
        select: { blockedTaskId: true, blockingTaskId: true },
      });
      if (!edge) throw new TRPCError({ code: 'NOT_FOUND', message: 'Dependency not found.' });
      await lockTasks(ctx.db, [edge.blockedTaskId, edge.blockingTaskId]);
      await assertTaskAccess(ctx, edge.blockedTaskId);
      await assertTaskAccess(ctx, edge.blockingTaskId);
      await ctx.db.taskBlocker.delete({ where: { id: input.id } });
      return { success: true };
    }),

  // ============ BOARD MUTATIONS ============

  createBoard: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        name: z.string().min(1, 'Board name is required'),
        description: z.string().optional(),
        createDefaultColumns: z.boolean().default(true),
        // IMP-PROJ-07: start a board from a named column template.
        template: z.enum(['kanban', 'scrum', 'simple', 'bugtracker']).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertProjectAccess(ctx, input.projectId);
      // IMP-PROJ-07: per-template column sets. Falls back to the kanban default.
      const BOARD_TEMPLATES: Record<string, string[]> = {
        kanban: ['Backlog', 'To Do', 'In Progress', 'Review', 'Done'],
        scrum: ['Backlog', 'Sprint Backlog', 'In Progress', 'Review', 'Done'],
        simple: ['To Do', 'Doing', 'Done'],
        bugtracker: ['Reported', 'Triaged', 'In Progress', 'Testing', 'Closed'],
      };
      const columnNames = input.template
        ? BOARD_TEMPLATES[input.template]
        : ['Backlog', 'To Do', 'In Progress', 'Review', 'Done'];
      const wantColumns = input.template ? true : input.createDefaultColumns;
      return ctx.db.board.create({
        data: {
          name: input.name,
          description: input.description,
          projectId: input.projectId,
          columns: wantColumns
            ? { create: columnNames.map((name, order) => ({ name, order })) }
            : undefined,
          labels: wantColumns
            ? {
                create: [
                  { name: 'Bug', color: '#EF4444' },
                  { name: 'Feature', color: '#2563EB' },
                  { name: 'Enhancement', color: '#0EA5E9' },
                  { name: 'Design', color: '#F59E0B' },
                  { name: 'Urgent', color: '#DC2626' },
                ],
              }
            : undefined,
        },
      });
    }),

  deleteBoard: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await assertBoardAccess(ctx, input.id, { manage: true });
      return ctx.db.board.delete({ where: { id: input.id } });
    }),

  // ============ COLUMN MUTATIONS ============

  reorderColumns: protectedProcedure
    .input(
      z.object({
        boardId: z.string(),
        columnId: z.string(),
        newOrder: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertBoardAccess(ctx, input.boardId);
      const column = await ctx.db.column.findUnique({ where: { id: input.columnId } });
      // Ensure the column actually belongs to the board the caller is authorized
      // for — otherwise a member of board A could reorder a column in board B.
      if (!column || column.boardId !== input.boardId) throw new TRPCError({ code: 'NOT_FOUND' });

      const oldOrder = column.order;
      const newOrder = input.newOrder;

      if (oldOrder === newOrder) return { success: true };

      await ctx.db.$transaction(async (tx) => {
        if (oldOrder < newOrder) {
          await tx.column.updateMany({
            where: { boardId: input.boardId, order: { gt: oldOrder, lte: newOrder } },
            data: { order: { decrement: 1 } },
          });
        } else {
          await tx.column.updateMany({
            where: { boardId: input.boardId, order: { gte: newOrder, lt: oldOrder } },
            data: { order: { increment: 1 } },
          });
        }

        await tx.column.update({
          where: { id: input.columnId },
          data: { order: newOrder },
        });
      });

      return { success: true };
    }),

  createColumn: protectedProcedure
    .input(
      z.object({
        boardId: z.string(),
        name: z.string().min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertBoardAccess(ctx, input.boardId);
      const maxOrder = await ctx.db.column.aggregate({
        _max: { order: true },
        where: { boardId: input.boardId },
      });

      return ctx.db.column.create({
        data: {
          name: input.name,
          boardId: input.boardId,
          order: (maxOrder._max.order ?? -1) + 1,
        },
      });
    }),

  updateColumn: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1).optional(),
        // IMP-PROJ-07: per-column WIP limit. undefined = leave unchanged,
        // null = clear the limit, 0+ = set it.
        wipLimit: z.number().int().min(0).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertColumnAccess(ctx, input.id);
      return ctx.db.column.update({
        where: { id: input.id },
        // Prisma treats `undefined` as "don't touch" and `null` as "set null",
        // which is exactly the semantics we want for an optional clearable limit.
        data: { name: input.name, wipLimit: input.wipLimit },
      });
    }),

  deleteColumn: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await assertColumnAccess(ctx, input.id, { manage: true });
      return ctx.db.column.delete({ where: { id: input.id } });
    }),

  // ============ TASK DETAIL ============

  getTaskDetail: transactionalProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const visible = await visibleGraphTasks(
        ctx.db,
        ctx.session.user,
        Prisma.sql`
        SELECT id,"parentId" FROM tasks WHERE id=${input.id}
      `
      );
      await assertTaskAccess(ctx, input.id);
      if (!visible.has(input.id)) throw new TRPCError({ code: 'FORBIDDEN' });
      const task = await ctx.db.task.findUnique({
        where: { id: input.id },
        include: {
          column: {
            select: {
              id: true,
              name: true,
              board: { select: { id: true, name: true, projectId: true } },
            },
          },
          createdBy: { select: { id: true, name: true, avatar: true } },
          assignees: {
            include: { user: { select: { id: true, name: true, avatar: true, title: true } } },
          },
          // IMP-PROJ-06: subtasks + parent + dependency edges.
          parent: { select: { id: true, title: true } },
          subtasks: {
            orderBy: { order: 'asc' },
            select: {
              id: true,
              title: true,
              // Column name lets the sheet infer a "done" subtask (see DONE_RE).
              column: { select: { id: true, name: true } },
            },
          },
          // Tasks that block THIS one ("Blocked by"). Edge id is needed to remove it.
          blockedBy: {
            select: {
              id: true,
              blockingTask: {
                select: { id: true, title: true, column: { select: { name: true } } },
              },
            },
          },
          // Tasks THIS one blocks ("Blocking").
          blocking: {
            select: {
              id: true,
              blockedTask: {
                select: { id: true, title: true, column: { select: { name: true } } },
              },
            },
          },
          labels: { include: { label: true } },
          checklists: {
            orderBy: { order: 'asc' },
            include: { items: { orderBy: { order: 'asc' } } },
          },
          comments: {
            where: { parentId: null },
            orderBy: { createdAt: 'asc' },
            include: {
              user: { select: { id: true, name: true, avatar: true } },
              replies: {
                orderBy: { createdAt: 'asc' },
                include: { user: { select: { id: true, name: true, avatar: true } } },
              },
            },
          },
          attachments: { orderBy: { createdAt: 'desc' } },
        },
      });
      if (!task) return null;
      if (task.parentId && !visible.has(task.parentId)) {
        task.parentId = null;
        task.parent = null;
      }
      task.subtasks = task.subtasks.filter((child) => visible.has(child.id));
      task.blockedBy = task.blockedBy.filter((edge) => visible.has(edge.blockingTask.id));
      task.blocking = task.blocking.filter((edge) => visible.has(edge.blockedTask.id));
      return task;
    }),

  addComment: protectedProcedure
    .input(
      z.object({
        taskId: z.string(),
        content: z.string().min(1),
        parentId: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertTaskAccess(ctx, input.taskId);
      // PROJ-06: a reply's parent must belong to the SAME task, else a parentId
      // from another task threads an orphaned reply across tasks.
      await taskRule(() => assertReplyTargetInTask(ctx.db, input.taskId, input.parentId));
      return ctx.db.taskComment.create({
        data: {
          content: input.content,
          taskId: input.taskId,
          userId: ctx.session.user.id,
          parentId: input.parentId,
        },
        include: {
          user: { select: { id: true, name: true, avatar: true } },
        },
      });
    }),

  // PROJ-04: task attachments were fetched but never rendered, with no way to
  // add or remove them. These wire the existing TaskAttachment model + /api/upload
  // pipeline to the detail sheet.
  addTaskAttachment: protectedProcedure
    .input(
      z.object({
        taskId: z.string(),
        name: z.string().min(1),
        url: z.string().min(1),
        type: z.string().optional(),
        size: z.number().int().nonnegative().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertTaskAccess(ctx, input.taskId);
      // DEV-837: only the caller's own upload can become this attachment's file.
      return ctx.db.$transaction(async (tx) => {
        const attachment = await tx.taskAttachment.create({
          data: {
            taskId: input.taskId,
            name: input.name,
            url: input.url,
            type: input.type ?? null,
            size: input.size ?? null,
          },
        });
        await claimUploadOrThrow(tx, input.url, ctx.session.user.id, {
          type: 'TASK_ATTACHMENT',
          id: attachment.id,
        });
        return attachment;
      });
    }),

  deleteTaskAttachment: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const attachment = await ctx.db.taskAttachment.findUnique({
        where: { id: input.id },
        select: { taskId: true },
      });
      if (!attachment) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, attachment.taskId);
      return ctx.db.taskAttachment.delete({ where: { id: input.id } });
    }),

  toggleChecklistItem: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        completed: z.boolean(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Resolve the owning task (checklist item → checklist → task) for the access check.
      const item = await ctx.db.taskChecklistItem.findUnique({
        where: { id: input.id },
        select: { checklist: { select: { taskId: true } } },
      });
      if (!item) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, item.checklist.taskId);
      return ctx.db.taskChecklistItem.update({
        where: { id: input.id },
        data: { completed: input.completed },
      });
    }),

  // IMP-PROJ-02: full checklist management (was toggle-only; checklists only
  // appeared if imported from Trello).
  createChecklist: protectedProcedure
    .input(z.object({ taskId: z.string(), name: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await assertTaskAccess(ctx, input.taskId);
      const max = await ctx.db.taskChecklist.aggregate({
        _max: { order: true },
        where: { taskId: input.taskId },
      });
      return ctx.db.taskChecklist.create({
        data: { taskId: input.taskId, name: input.name, order: (max._max.order ?? -1) + 1 },
      });
    }),

  renameChecklist: protectedProcedure
    .input(z.object({ id: z.string(), name: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const cl = await ctx.db.taskChecklist.findUnique({
        where: { id: input.id },
        select: { taskId: true },
      });
      if (!cl) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, cl.taskId);
      return ctx.db.taskChecklist.update({ where: { id: input.id }, data: { name: input.name } });
    }),

  deleteChecklist: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const cl = await ctx.db.taskChecklist.findUnique({
        where: { id: input.id },
        select: { taskId: true },
      });
      if (!cl) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, cl.taskId);
      await ctx.db.taskChecklist.delete({ where: { id: input.id } }); // cascades items
      return { success: true };
    }),

  addChecklistItem: protectedProcedure
    .input(z.object({ checklistId: z.string(), text: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const cl = await ctx.db.taskChecklist.findUnique({
        where: { id: input.checklistId },
        select: { taskId: true },
      });
      if (!cl) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, cl.taskId);
      const max = await ctx.db.taskChecklistItem.aggregate({
        _max: { order: true },
        where: { checklistId: input.checklistId },
      });
      return ctx.db.taskChecklistItem.create({
        data: {
          checklistId: input.checklistId,
          text: input.text,
          order: (max._max.order ?? -1) + 1,
        },
      });
    }),

  renameChecklistItem: protectedProcedure
    .input(z.object({ id: z.string(), text: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const item = await ctx.db.taskChecklistItem.findUnique({
        where: { id: input.id },
        select: { checklist: { select: { taskId: true } } },
      });
      if (!item) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, item.checklist.taskId);
      return ctx.db.taskChecklistItem.update({
        where: { id: input.id },
        data: { text: input.text },
      });
    }),

  deleteChecklistItem: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const item = await ctx.db.taskChecklistItem.findUnique({
        where: { id: input.id },
        select: { checklist: { select: { taskId: true } } },
      });
      if (!item) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, item.checklist.taskId);
      await ctx.db.taskChecklistItem.delete({ where: { id: input.id } });
      return { success: true };
    }),

  updateTaskAssignees: protectedProcedure
    .input(
      z.object({
        taskId: z.string(),
        assigneeIds: z.array(z.string()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertTaskAccess(ctx, input.taskId);
      const uniqueAssignees = [...new Set(input.assigneeIds)];
      await assertInOrganization(ctx.db.user, workspaceId(ctx), uniqueAssignees);

      // PROJ-05: assignees must be members of this task's project (and exist).
      if (uniqueAssignees.length > 0) {
        const t = await ctx.db.task.findUnique({
          where: { id: input.taskId },
          select: { column: { select: { board: { select: { projectId: true } } } } },
        });
        await taskRule(() =>
          assertAssigneesAreProjectMembers(ctx.db, t!.column.board.projectId, uniqueAssignees)
        );
      }

      // Capture who was already assigned so we only email the *newly* added.
      const existing = await ctx.db.taskAssignee.findMany({
        where: { taskId: input.taskId },
        select: { userId: true },
      });
      const existingIds = new Set(existing.map((e) => e.userId));

      await ctx.db.taskAssignee.deleteMany({ where: { taskId: input.taskId } });
      if (uniqueAssignees.length > 0) {
        await ctx.db.taskAssignee.createMany({
          data: uniqueAssignees.map((userId) => ({ taskId: input.taskId, userId })),
          skipDuplicates: true,
        });
      }

      // Email teammates newly assigned — never the actor, never re-notify.
      const added = uniqueAssignees.filter(
        (id) => !existingIds.has(id) && id !== ctx.session.user.id
      );
      if (added.length > 0) {
        const task = await ctx.db.task.findUnique({
          where: { id: input.taskId },
          include: {
            column: {
              select: {
                board: {
                  select: { id: true, name: true, project: { select: { id: true, name: true } } },
                },
              },
            },
          },
        });
        if (task) {
          const board = task.column.board;
          const url = taskUrl(board.project.id, board.id, task.id);
          const dueDate = task.dueDate ? formatDue(task.dueDate) : undefined;
          notify(ctx.db, added, {
            type: 'task_assigned',
            title: 'New task assigned',
            message: `${ctx.session.user.name} assigned you “${task.title}” in ${board.project.name}`,
            entityType: 'Task',
            entityId: task.id,
            email: (r) =>
              templates.taskAssigned({
                assigneeName: r.name,
                taskTitle: task.title,
                projectName: board.project.name,
                boardName: board.name,
                priority: task.priority,
                dueDate,
                assignedByName: ctx.session.user.name,
                description: task.description ?? undefined,
                url,
              }),
          });
        }
      }

      return { success: true };
    }),

  // ============ MILESTONES ============

  createMilestone: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        name: z.string().min(1),
        description: z.string().optional(),
        dueDate: z.date(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertProjectAccess(ctx, input.projectId);
      return ctx.db.milestone.create({ data: input });
    }),

  updateMilestone: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1).optional(),
        description: z.string().nullable().optional(),
        dueDate: z.date().optional(),
        completedAt: z.date().nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...data } = input;
      const milestone = await ctx.db.milestone.findUnique({
        where: { id },
        select: { projectId: true },
      });
      if (!milestone) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertProjectAccess(ctx, milestone.projectId);
      return ctx.db.milestone.update({ where: { id }, data });
    }),

  deleteMilestone: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const milestone = await ctx.db.milestone.findUnique({
        where: { id: input.id },
        select: { projectId: true },
      });
      if (!milestone) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertProjectAccess(ctx, milestone.projectId);
      return ctx.db.milestone.delete({ where: { id: input.id } });
    }),

  // ============ PROJECT FILES ============

  /**
   * Attach an already-uploaded file (blob persisted via /api/upload) to a project.
   * Any project member or admin may add files.
   */
  addFile: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        name: z.string().min(1),
        url: z.string().min(1),
        type: z.string().optional(),
        size: z.number().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertProjectAccess(ctx, input.projectId);
      // DEV-837: only the caller's own upload can become this project's file.
      const file = await ctx.db.$transaction(async (tx) => {
        const created = await tx.projectFile.create({
          data: {
            name: input.name,
            url: input.url,
            type: input.type,
            size: input.size,
            projectId: input.projectId,
            uploadedById: ctx.session.user.id,
          },
        });
        await claimUploadOrThrow(tx, input.url, ctx.session.user.id, {
          type: 'PROJECT_FILE',
          id: created.id,
        });
        return created;
      });
      logActivity(ctx.db, ctx.session.user.id, {
        type: 'project_file_added',
        message: `uploaded ${file.name}`,
        entityType: 'Project',
        entityId: input.projectId,
      });
      return file;
    }),

  // ============ LABELS ============

  getBoardLabels: protectedProcedure
    .input(z.object({ boardId: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertBoardAccess(ctx, input.boardId);
      return ctx.db.label.findMany({
        where: { boardId: input.boardId },
        orderBy: { name: 'asc' },
      });
    }),

  createLabel: protectedProcedure
    .input(
      z.object({
        boardId: z.string(),
        name: z.string().min(1),
        color: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertBoardAccess(ctx, input.boardId);
      return ctx.db.label.create({
        data: { name: input.name, color: input.color, boardId: input.boardId },
      });
    }),

  addLabelToTask: protectedProcedure
    .input(z.object({ taskId: z.string(), labelId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.$transaction(async (tx) => {
        // Keep the task on the authorized board through validation and attachment.
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${input.taskId} FOR UPDATE`;
        await assertTaskAccess({ ...ctx, db: tx }, input.taskId);
        const task = await tx.task.findUnique({
          where: { id: input.taskId },
          select: { column: { select: { boardId: true } } },
        });
        if (!task) throw new TRPCError({ code: 'NOT_FOUND' });
        // Exact board equality also authorizes the label through the task's
        // project. Do not disclose whether a label exists on another board.
        const label = await tx.label.findFirst({
          where: { id: input.labelId, boardId: task.column.boardId },
          select: { id: true },
        });
        if (!label) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Label must belong to the task board.',
          });
        }
        return tx.taskLabel.create({
          data: { taskId: input.taskId, labelId: label.id },
        });
      });
    }),

  removeLabelFromTask: protectedProcedure
    .input(z.object({ taskId: z.string(), labelId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await assertTaskAccess(ctx, input.taskId);
      await ctx.db.taskLabel.deleteMany({
        where: { taskId: input.taskId, labelId: input.labelId },
      });
      return { success: true };
    }),

  // IMP-PROJ-05: board rename/description (was create/delete only).
  updateBoard: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1).optional(),
        description: z.string().nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertBoardAccess(ctx, input.id, { manage: true });
      const { id, ...data } = input;
      return ctx.db.board.update({ where: { id }, data });
    }),

  // IMP-PROJ-05: label rename/recolor.
  updateLabel: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1).optional(),
        color: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const label = await ctx.db.label.findUnique({
        where: { id: input.id },
        select: { boardId: true },
      });
      if (!label) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertBoardAccess(ctx, label.boardId, { manage: true });
      const { id, ...data } = input;
      return ctx.db.label.update({ where: { id }, data });
    }),

  // IMP-PROJ-05: label delete (detaches from tasks first to avoid FK errors).
  deleteLabel: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const label = await ctx.db.label.findUnique({
        where: { id: input.id },
        select: { boardId: true },
      });
      if (!label) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertBoardAccess(ctx, label.boardId, { manage: true });
      await ctx.db.$transaction([
        ctx.db.taskLabel.deleteMany({ where: { labelId: input.id } }),
        ctx.db.label.delete({ where: { id: input.id } }),
      ]);
      return { success: true };
    }),

  // IMP-PROJ-05: project-file delete.
  deleteFile: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const file = await ctx.db.projectFile.findUnique({
        where: { id: input.id },
        select: { projectId: true },
      });
      if (!file) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertProjectAccess(ctx, file.projectId);
      return ctx.db.projectFile.delete({ where: { id: input.id } });
    }),

  // IMP-PROJ-04: comment edit (author or admin).
  updateComment: protectedProcedure
    .input(z.object({ id: z.string(), content: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const comment = await ctx.db.taskComment.findUnique({
        where: { id: input.id },
        select: { taskId: true, userId: true },
      });
      if (!comment) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, comment.taskId);
      if (comment.userId !== ctx.session.user.id && ctx.session.user.role !== 'ADMIN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only edit your own comment.' });
      }
      return ctx.db.taskComment.update({
        where: { id: input.id },
        data: { content: input.content },
        include: { user: { select: { id: true, name: true, avatar: true } } },
      });
    }),

  // IMP-PROJ-04: comment delete (author or admin; removes its replies first).
  deleteComment: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const comment = await ctx.db.taskComment.findUnique({
        where: { id: input.id },
        select: { taskId: true, userId: true },
      });
      if (!comment) throw new TRPCError({ code: 'NOT_FOUND' });
      await assertTaskAccess(ctx, comment.taskId);
      if (comment.userId !== ctx.session.user.id && ctx.session.user.role !== 'ADMIN') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You can only delete your own comment.',
        });
      }
      await ctx.db.$transaction([
        ctx.db.taskComment.deleteMany({ where: { parentId: input.id } }),
        ctx.db.taskComment.delete({ where: { id: input.id } }),
      ]);
      return { success: true };
    }),

  // IMP-PROJ-10: surface the task's already-logged activity (created/completed/...).
  getTaskActivity: protectedProcedure
    .input(z.object({ taskId: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertTaskAccess(ctx, input.taskId);
      return ctx.db.activity.findMany({
        where: { entityType: 'Task', entityId: input.taskId },
        orderBy: { createdAt: 'desc' },
        take: 30,
        include: { user: { select: { id: true, name: true, avatar: true } } },
      });
    }),

  // ============ TIME TRACKING (IMP-PROJ-01) ============
  //
  // Per-task / per-project time logging, scoped to project members. Entries roll
  // up per task / project / user (getTimeRollup) — the totals a finance/billing
  // flow reads. hours is Decimal(5,2); see `hoursInput` for the validation bound.

  // Log time against a project (optionally a specific task on it). The entry's
  // userId is always the caller; access requires project membership (or admin).
  logTime: transactionalProcedure
    .input(
      z.object({
        taskId: z.string().min(1).optional(),
        idempotencyKey: z.uuid(),
        projectId: z.string(),
        hours: hoursInput,
        description: z.string().optional(),
        date: z.date(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // If a task is named, derive + validate its project so the entry's taskId
      // and projectId can never drift apart.
      if (input.taskId) {
        await lockTasks(ctx.db, [input.taskId]);
        const t = await ctx.db.task.findUnique({
          where: { id: input.taskId },
          select: { column: { select: { board: { select: { projectId: true } } } } },
        });
        if (!t) throw new TRPCError({ code: 'NOT_FOUND', message: 'Task not found.' });
        if (t.column.board.projectId !== input.projectId) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'That task does not belong to the given project.',
          });
        }
      }
      // Member-or-admin on the project gates both project- and task-level logs.
      await assertProjectAccess(ctx, input.projectId);

      // The primary key is already unique. Scope the submission UUID to its
      // tenant and actor so independent callers cannot collide or retrieve each other's entry.
      const id = createHash('sha256')
        .update(JSON.stringify([workspaceId(ctx), ctx.session.user.id, input.idempotencyKey]))
        .digest('hex');
      await ctx.db.timeEntry.createMany({
        skipDuplicates: true,
        data: {
          id,
          userId: ctx.session.user.id,
          taskId: input.taskId ?? null,
          projectId: input.projectId,
          hours: input.hours,
          description: input.description ?? null,
          date: input.date,
        },
      });
      const entry = await ctx.db.timeEntry.findUniqueOrThrow({ where: { id } });
      if (
        entry.projectId !== input.projectId ||
        entry.taskId !== (input.taskId ?? null) ||
        Number(entry.hours) !== input.hours ||
        entry.date.getTime() !== input.date.getTime() ||
        entry.description !== (input.description ?? null)
      ) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Time entry submission already used.' });
      }
      return entry;
    }),

  // Edit a time entry — only its owner (or an admin) may do so.
  updateTimeEntry: transactionalProcedure
    .input(
      z.object({
        id: z.string(),
        hours: hoursInput.optional(),
        description: z.string().nullable().optional(),
        date: z.date().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await ctx.db.$queryRaw`SELECT id FROM time_entries WHERE id=${input.id} FOR UPDATE`;
      const entry = await ctx.db.timeEntry.findUnique({
        where: { id: input.id },
        select: { userId: true, projectId: true },
      });
      if (!entry) throw new TRPCError({ code: 'NOT_FOUND', message: 'Time entry not found.' });
      await assertProjectAccess(ctx, entry.projectId);
      if (entry.userId !== ctx.session.user.id && ctx.session.user.role !== 'ADMIN') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You can only edit your own time entries.',
        });
      }
      const { id, ...data } = input;
      return ctx.db.timeEntry.update({ where: { id }, data });
    }),

  // Delete a time entry — only its owner (or an admin) may do so.
  deleteTimeEntry: transactionalProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.$queryRaw`SELECT id FROM time_entries WHERE id=${input.id} FOR UPDATE`;
      const entry = await ctx.db.timeEntry.findUnique({
        where: { id: input.id },
        select: { userId: true, projectId: true },
      });
      if (!entry) throw new TRPCError({ code: 'NOT_FOUND', message: 'Time entry not found.' });
      await assertProjectAccess(ctx, entry.projectId);
      if (entry.userId !== ctx.session.user.id && ctx.session.user.role !== 'ADMIN') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You can only delete your own time entries.',
        });
      }
      await ctx.db.timeEntry.delete({ where: { id: input.id } });
      return { success: true };
    }),

  // All time entries logged against a task (newest first), with the logger's id +
  // name for display. Access-checked via the task's project.
  listTaskTime: transactionalProcedure
    .input(z.object({ taskId: z.string() }))
    .query(async ({ ctx, input }) => {
      await lockTasks(ctx.db, [input.taskId]);
      await assertTaskAccess(ctx, input.taskId);
      return ctx.db.timeEntry.findMany({
        where: { taskId: input.taskId },
        orderBy: { date: 'desc' },
        include: { user: { select: { id: true, name: true, avatar: true } } },
      });
    }),

  // Rolls up logged time for a project: the grand total plus per-user and
  // per-task breakdowns. This is the hook a finance/billing flow reads — the
  // returned totals are the hours a project (or a teammate) can be billed for.
  getTimeRollup: protectedProcedure
    .input(z.object({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      await assertProjectAccess(ctx, input.projectId);

      // Use one PostgreSQL snapshot for totals and labels. A concurrent move
      // commits the task and its time records together.
      const groups = await ctx.db.$queryRaw<
        {
          grouping: number;
          userId: string | null;
          taskId: string | null;
          name: string | null;
          avatar: string | null;
          title: string | null;
          hours: number;
          entries: number;
        }[]
      >`
        WITH totals AS (
          SELECT GROUPING("userId", "taskId") AS grouping, "userId", "taskId",
                 COALESCE(sum(hours),0)::float8 AS hours, count(*)::int AS entries
          FROM time_entries WHERE "projectId" = ${input.projectId}
          GROUP BY GROUPING SETS ((), ("userId"), ("taskId"))
        )
        SELECT totals.*, u.name, u.avatar, t.title FROM totals
        LEFT JOIN users u ON u.id = totals."userId"
        LEFT JOIN tasks t ON t.id = totals."taskId"
        ORDER BY hours DESC
      `;
      const total = groups.find((group) => group.grouping === 3)!;
      return {
        projectId: input.projectId,
        totalHours: total.hours,
        entryCount: total.entries,
        byUser: groups.flatMap((group) =>
          group.userId
            ? [
                {
                  userId: group.userId,
                  name: group.name ?? 'Unknown user',
                  avatar: group.avatar,
                  hours: group.hours,
                  entries: group.entries,
                },
              ]
            : []
        ),
        byTask: groups
          .filter((group) => group.grouping === 2)
          .map((group) => ({
            taskId: group.taskId,
            title: group.taskId ? (group.title ?? 'Deleted task') : 'Project-level (no task)',
            hours: group.hours,
            entries: group.entries,
          })),
      };
    }),
});
