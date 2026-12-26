import { workspaceMonthRange, workspaceTimezone, workspaceToday } from '@/lib/timezone';
import { z } from 'zod';
import { hasModule } from '@/lib/entitlements';
import { visibleActivityTypes } from '@/lib/activity-access';
import { resolveNoteAccess } from './notes';
import { router, protectedProcedure, adminProcedure, assertModuleLicensed } from '../trpc';
import { getOutstandingInvoiceGroups } from '@/lib/finance/outstanding';
import { fromCurrencyGroups, currenciesPresent, type CurrencyAmount } from '@/lib/finance/currency';

// IMP-DASH-02: stable keys for the dashboard widgets a user may hide. The Next
// Meeting banner, KPI cards, and admin Revenue chart are intentionally NOT
// toggleable — they stay always-on to avoid edge cases.
const TOGGLEABLE_WIDGETS = ['myTasks', 'deadlines', 'activity', 'projects'] as const;

/**
 * Safely coerce a stored `User.preferences` JSON blob into the shape we rely on.
 * Anything malformed (null, non-object, wrong types) falls back to a sane empty
 * default so the dashboard never crashes on bad data.
 */
function parsePreferences(raw: unknown): { hiddenWidgets: string[] } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const hidden = (raw as Record<string, unknown>).hiddenWidgets;
    if (Array.isArray(hidden)) {
      return { hiddenWidgets: hidden.filter((w): w is string => typeof w === 'string') };
    }
  }
  return { hiddenWidgets: [] };
}

export const dashboardRouter = router({
  // IMP-DASH-02: read the caller's dashboard widget preferences.
  getPreferences: protectedProcedure.query(async ({ ctx }) => {
    const user = await ctx.db.user.findUnique({
      where: { id: ctx.session.user.id },
      select: { preferences: true },
    });
    return parsePreferences(user?.preferences);
  }),

  // IMP-DASH-02: persist which widgets the caller has hidden. We merge into the
  // existing preferences object so unrelated keys are preserved, and ignore any
  // unknown widget keys so the stored set stays clean.
  updatePreferences: protectedProcedure
    .input(z.object({ hiddenWidgets: z.array(z.string()) }))
    .mutation(async ({ ctx, input }) => {
      const hiddenWidgets = input.hiddenWidgets.filter((w) =>
        (TOGGLEABLE_WIDGETS as readonly string[]).includes(w)
      );

      const existing = await ctx.db.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { preferences: true },
      });
      const base =
        existing?.preferences &&
        typeof existing.preferences === 'object' &&
        !Array.isArray(existing.preferences)
          ? (existing.preferences as Record<string, unknown>)
          : {};

      await ctx.db.user.update({
        where: { id: ctx.session.user.id },
        data: { preferences: { ...base, hiddenWidgets } },
      });
      return { hiddenWidgets };
    }),

  // "The Sounding" design revamp (spec §6): best-effort persistence of the five
  // configurable surface toggles into the shared User.preferences blob under an
  // `appearance` key, so prefs follow the account. localStorage remains the
  // client-side source of truth (the PreferencesProvider applies them pre-paint);
  // this write is a non-blocking mirror. Stored alongside `hiddenWidgets`; the
  // base-merge here and in updatePreferences keeps the two independent.
  updateAppearance: protectedProcedure
    .input(
      z.object({
        density: z.enum(['default', 'compact']).optional(),
        type: z.enum(['default', 'lg']).optional(),
        accent: z.enum(['quiet', 'bold']).optional(),
        layout: z.enum(['rail', 'top']).optional(),
        icons: z.enum(['numeric', 'architectural']).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { preferences: true },
      });
      const base =
        existing?.preferences &&
        typeof existing.preferences === 'object' &&
        !Array.isArray(existing.preferences)
          ? (existing.preferences as Record<string, unknown>)
          : {};
      const currentAppearance =
        base.appearance && typeof base.appearance === 'object' && !Array.isArray(base.appearance)
          ? (base.appearance as Record<string, unknown>)
          : {};

      const appearance = { ...currentAppearance, ...input };
      await ctx.db.user.update({
        where: { id: ctx.session.user.id },
        data: { preferences: { ...base, appearance } },
      });
      return { appearance };
    }),

  getStats: protectedProcedure.query(async ({ ctx }) => {
    const isAdmin = ctx.session.user.role === 'ADMIN';
    const userId = ctx.session.user.id;

    const projectsEnabled = hasModule(ctx.entitlements, 'projects');
    const [activeProjects, totalTasks, completedTasksThisWeek, pendingLeaves] = await Promise.all([
      projectsEnabled
        ? ctx.db.project.count({
            where: isAdmin
              ? { status: 'ACTIVE' }
              : {
                  members: { some: { userId } },
                  status: 'ACTIVE',
                },
          })
        : 0,
      projectsEnabled
        ? ctx.db.task.count({
            where: isAdmin
              ? {}
              : {
                  assignees: { some: { userId } },
                },
          })
        : 0,
      projectsEnabled
        ? ctx.db.task.count({
            where: {
              ...(isAdmin ? {} : { assignees: { some: { userId } } }),
              column: { name: 'Done' },
              updatedAt: {
                gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
              },
            },
          })
        : 0,
      // DASH-02: non-admins must not receive the company-wide pending-leave count
      // (it shipped to every client even though only the admin card renders it).
      // Admins get the company total; everyone else gets their OWN pending count.
      hasModule(ctx.entitlements, 'hr')
        ? ctx.db.leaveRequest.count({
            where: { status: 'PENDING', ...(isAdmin ? {} : { userId }) },
          })
        : 0,
    ]);

    // Admin-only financial stats. FIN-02: revenue/expenses are per-currency
    // breakdowns (never a single cross-currency "$" sum).
    let revenue: CurrencyAmount[] = [];
    let expenses: CurrencyAmount[] = [];
    let outstandingInvoices = 0;

    if (isAdmin && hasModule(ctx.entitlements, 'finance')) {
      const now = new Date();
      const startOfMonth = workspaceMonthRange(ctx.organization?.timezone, now).from;

      const [incomeResult, expenseResult, outstandingResult] = await Promise.all([
        ctx.db.transaction.groupBy({
          by: ['currency'],
          _sum: { amount: true },
          // FIN-04: bound the upper end so a future-dated row can't inflate
          // "this month".
          where: { type: 'INCOME', date: { gte: startOfMonth, lte: now } },
        }),
        ctx.db.transaction.groupBy({
          by: ['currency'],
          _sum: { amount: true },
          where: { type: 'EXPENSE', date: { gte: startOfMonth, lte: now } },
        }),
        getOutstandingInvoiceGroups(ctx.db),
      ]);

      revenue = fromCurrencyGroups(incomeResult, 'amount');
      expenses = fromCurrencyGroups(expenseResult, 'amount');
      outstandingInvoices = outstandingResult.reduce((sum, group) => sum + Number(group.count), 0);
    }

    return {
      activeProjects,
      totalTasks,
      completedTasksThisWeek,
      pendingLeaves,
      revenue,
      expenses,
      outstandingInvoices,
      isAdmin,
    };
  }),

  getRecentActivity: protectedProcedure.query(async ({ ctx }) => {
    const isAdmin = ctx.session.user.role === 'ADMIN';
    const userId = ctx.session.user.id;
    const userSelect = { id: true, name: true, avatar: true, title: true } as const;

    // Every note activity follows the current note read policy, including old
    // messages recorded while the note was shared and the viewer's own actions.
    const projects = hasModule(ctx.entitlements, 'projects');
    const notes = hasModule(ctx.entitlements, 'notes');
    const types = visibleActivityTypes(isAdmin, (key) => hasModule(ctx.entitlements, key));
    if (!types.length) return [];
    const recent = await ctx.db.activity.findMany({
      where: { type: { in: types } },
      take: 80,
      orderBy: { createdAt: 'desc' },
      include: { user: { select: userSelect } },
    });

    const recentNoteIds = recent.flatMap((entry) =>
      entry.entityType === 'Note' && entry.entityId ? [entry.entityId] : []
    );
    const accessibleNotes =
      notes && recentNoteIds.length
        ? await ctx.db.note.findMany({
            where: { id: { in: recentNoteIds }, ...(await resolveNoteAccess(ctx)).where },
            select: { id: true },
          })
        : [];
    const noteIds = new Set(accessibleNotes.map((note) => note.id));
    const visibleActivity = recent.filter(
      (entry) =>
        entry.entityType !== 'Note' || (entry.entityId !== null && noteIds.has(entry.entityId))
    );
    if (isAdmin) return visibleActivity.slice(0, 20);

    const memberProjects = projects
      ? await ctx.db.projectMember.findMany({
          where: { userId },
          select: { projectId: true },
        })
      : [];
    const projectIds = new Set(memberProjects.map((m) => m.projectId));

    // Resolve each Task activity to its parent project so we can membership-check.
    const taskIds = recent
      .filter((a) => a.entityType === 'Task' && a.entityId)
      .map((a) => a.entityId as string);
    const taskProject = new Map<string, string>();
    if (taskIds.length) {
      const tasks = await ctx.db.task.findMany({
        where: { id: { in: taskIds } },
        select: { id: true, column: { select: { board: { select: { projectId: true } } } } },
      });
      for (const t of tasks) taskProject.set(t.id, t.column.board.projectId);
    }

    return visibleActivity
      .filter((a) => {
        if (a.userId === userId) return true; // the viewer's own action
        switch (a.entityType) {
          case 'Note':
            return true;
          case 'Project':
            return a.entityId ? projectIds.has(a.entityId) : false;
          case 'Task':
            return a.entityId ? projectIds.has(taskProject.get(a.entityId) ?? '') : false;
          default:
            return false;
        }
      })
      .slice(0, 20);
  }),

  getUpcomingDeadlines: protectedProcedure.query(async ({ ctx }) => {
    if (!hasModule(ctx.entitlements, 'projects')) return [];
    const isAdmin = ctx.session.user.role === 'ADMIN';
    const userId = ctx.session.user.id;

    return ctx.db.milestone.findMany({
      where: {
        completedAt: null,
        // Milestones use UTC date-only values. Keep today's deadlines in the
        // list through the end of the workspace's calendar day.
        dueDate: { gte: new Date(workspaceToday(ctx.organization?.timezone)) },
        ...(isAdmin
          ? {}
          : {
              project: { members: { some: { userId } } },
            }),
      },
      take: 10,
      orderBy: { dueDate: 'asc' },
      include: {
        project: {
          select: { id: true, name: true, status: true },
        },
      },
    });
  }),

  getProjectCards: protectedProcedure.query(async ({ ctx }) => {
    if (!hasModule(ctx.entitlements, 'projects')) return [];
    const isAdmin = ctx.session.user.role === 'ADMIN';
    const userId = ctx.session.user.id;

    const clients = hasModule(ctx.entitlements, 'clients');
    const projects = await ctx.db.project.findMany({
      where: {
        status: { in: ['ACTIVE', 'IN_DEVELOPMENT'] },
        ...(isAdmin ? {} : { members: { some: { userId } } }),
      },
      include: {
        client: clients && { select: { id: true, name: true } },
        members: {
          include: {
            user: { select: { id: true, name: true, avatar: true } },
          },
        },
        _count: {
          select: {
            boards: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    // Prisma Decimal is not serializable across the RSC boundary (SSR prefetch →
    // HydrationBoundary). Convert budget to a plain number, like getStats does.
    return projects.map((p) => ({
      ...p,
      client: clients ? p.client : null,
      clientId: clients ? p.clientId : null,
      budget: p.budget == null ? null : Number(p.budget),
    }));
  }),

  getMyTasks: protectedProcedure.query(async ({ ctx }) => {
    if (!hasModule(ctx.entitlements, 'projects')) return [];
    const isAdmin = ctx.session.user.role === 'ADMIN';
    const userId = ctx.session.user.id;

    return ctx.db.task.findMany({
      where: {
        assignees: { some: { userId } },
        column: {
          name: { not: 'Done' },
          // Assignee rows can outlive a cross-project move performed by an old
          // client or integration. Do not let that stale relationship disclose
          // the destination project through the dashboard. Organization admins
          // retain their existing all-project capability.
          ...(isAdmin ? {} : { board: { project: { members: { some: { userId } } } } }),
        },
      },
      include: {
        column: {
          select: {
            name: true,
            board: { select: { id: true, projectId: true } },
          },
        },
        labels: { include: { label: true } },
        assignees: {
          include: {
            user: { select: { id: true, name: true, avatar: true } },
          },
        },
        _count: { select: { comments: true, checklists: true } },
      },
      orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }],
      take: 8,
    });
  }),

  getRevenueChart: adminProcedure.query(async ({ ctx }) => {
    assertModuleLicensed(ctx, 'finance');
    const months = 6;

    const now = new Date();
    const zone = workspaceTimezone(ctx.organization?.timezone);
    const monthRanges = Array.from({ length: months }, (_, i) =>
      workspaceMonthRange(zone, now, i + 1 - months)
    );
    const label = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      month: 'short',
      year: 'numeric',
    });

    // FIN-02: group each month by currency so the chart never blends USD + PKR.
    // The client renders one currency series at a time (USD-first by default).
    const results = await Promise.all(
      monthRanges.flatMap(({ from, to }) => [
        ctx.db.transaction.groupBy({
          by: ['currency'],
          _sum: { amount: true },
          where: { type: 'INCOME', date: { gte: from, lt: to } },
        }),
        ctx.db.transaction.groupBy({
          by: ['currency'],
          _sum: { amount: true },
          where: { type: 'EXPENSE', date: { gte: from, lt: to } },
        }),
      ])
    );

    const monthIncome = monthRanges.map((_, idx) => fromCurrencyGroups(results[idx * 2], 'amount'));
    const monthExpense = monthRanges.map((_, idx) =>
      fromCurrencyGroups(results[idx * 2 + 1], 'amount')
    );
    const currencies = currenciesPresent(...monthIncome, ...monthExpense);

    const amountFor = (
      groups: Array<{ currency: string; _sum: { amount: unknown } }>,
      currency: string
    ) => Number(groups.find((g) => g.currency === currency)?._sum.amount ?? 0);

    const byCurrency: Record<
      string,
      Array<{ month: string; income: number; expense: number; profit: number }>
    > = {};
    for (const currency of currencies) {
      byCurrency[currency] = monthRanges.map(({ from }, idx) => {
        const income = amountFor(results[idx * 2], currency);
        const expense = amountFor(results[idx * 2 + 1], currency);
        return {
          month: label.format(from),
          income,
          expense,
          profit: income - expense,
        };
      });
    }

    return { currencies, byCurrency };
  }),
});
