import { tool } from 'ai';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { isSupportSessionActor } from '@/lib/tenancy/support-session-rule';
import type { AssistantHelpers, ToolSet } from '@/lib/ai/context';

// Resolve the current request actor again when an approved write executes. The
// full procedure path preserves the HR module gate, audit and support-session rule.
async function resignationCaller(h: AssistantHelpers) {
  const { createTRPCContext } = await import('@/server/trpc');
  const { appRouter } = await import('@/server/routers/_app');
  const ctx = await createTRPCContext();
  if (
    ctx.session?.user.id !== h.ctx.userId ||
    ctx.organization?.id !== h.ctx.organizationId ||
    isSupportSessionActor(ctx) !== Boolean(h.ctx.supportSession)
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Your session has changed. Start again.' });
  }
  ctx.audit.detail.metadata = { via: 'assistant' };
  return appRouter.createCaller(ctx).resignations;
}

function procedureError(error: unknown) {
  if (error instanceof TRPCError && error.code !== 'INTERNAL_SERVER_ERROR')
    return { error: error.message };
  throw error;
}

export function buildResignationsTools(h: AssistantHelpers): ToolSet {
  const tools: ToolSet = {};

  // ────────────────────────────────── READS ─────────────────────────────────

  // Mirror of resignations.mine — the current user's own resignation(s).
  tools.getMyResignation = tool({
    description:
      'Show the CURRENT user (your) own resignation and where it stands: PENDING review, APPROVED, DECLINED or WITHDRAWN, plus the stated reason, your proposed last day, any confirmed last working day, and the reviewer\'s note. Use for "did my resignation go through", "what\'s the status of my notice", "my resignation".',
    inputSchema: z.object({}),
    execute: async () => {
      const rows = await h.db.resignation.findMany({
        where: { userId: h.ctx.userId },
        select: {
          reason: true,
          proposedLastDay: true,
          status: true,
          reviewNote: true,
          lastWorkingDay: true,
          reviewedAt: true,
          createdAt: true,
          reviewedBy: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (rows.length === 0) {
        return { resignations: [], note: 'You have no resignation on file.' };
      }
      return {
        resignations: rows.map((r) => ({
          status: r.status,
          reason: r.reason,
          proposedLastDay: r.proposedLastDay,
          lastWorkingDay: r.lastWorkingDay,
          reviewNote: r.reviewNote,
          reviewedBy: r.reviewedBy?.name ?? null,
          reviewedAt: r.reviewedAt,
          submittedAt: r.createdAt,
        })),
      };
    },
  });

  // Mirror of resignations.listAll — the company-wide queue (HR / admin only).
  if (h.isAdminOrHr) {
    tools.listResignations = tool({
      description:
        'List the company-wide resignation queue — who has resigned, their proposed last day, the status, and who reviewed it. Optionally filter by status. Use for "pending resignations", "who is leaving", "resignations awaiting review". HR / admin only.',
      inputSchema: z.object({
        status: z
          .enum(['PENDING', 'APPROVED', 'DECLINED', 'WITHDRAWN'])
          .nullish()
          .describe('Optional status filter; omit for all resignations'),
      }),
      execute: async ({ status }) => {
        if (!h.isAdminOrHr || !(await h.can('resignation:readAll'))) {
          return { error: 'Resignations are restricted to HR and administrators.' };
        }
        const rows = await h.db.resignation.findMany({
          where: status ? { status } : undefined,
          include: {
            user: { select: { name: true, title: true, department: true, role: true } },
            reviewedBy: { select: { name: true } },
          },
          orderBy: { createdAt: 'desc' },
        });
        return {
          count: rows.length,
          resignations: rows.map((r) => ({
            person: r.user.name,
            title: r.user.title,
            department: r.user.department,
            status: r.status,
            reason: r.reason,
            proposedLastDay: r.proposedLastDay,
            lastWorkingDay: r.lastWorkingDay,
            reviewedBy: r.reviewedBy?.name ?? null,
            reviewNote: r.reviewNote,
            submittedAt: r.createdAt,
          })),
        };
      },
    });
  }

  // ────────────────────────────────── WRITES ────────────────────────────────

  // Mirror of resignations.submit — file the current user's resignation and
  // notify queue readers. One pending request at a time.
  tools.submitResignation = tool({
    description:
      'Submit a resignation for the CURRENT user (you): records your reason and proposed last day, then notifies members who can read the resignation queue. You can only have one pending resignation at a time. Use for "I want to resign", "submit my resignation", "hand in my notice".',
    inputSchema: z.object({
      reason: z
        .string()
        .min(10)
        .max(2000)
        .describe('Why you are resigning (at least 10 characters)'),
      proposedLastDay: z
        .string()
        .describe('Your proposed last working day as an ISO date, e.g. "2026-07-31"'),
    }),
    needsApproval: true,
    execute: async ({ reason, proposedLastDay }) => {
      if (!(await h.can('resignation:request'))) {
        return { error: 'You are not able to submit a resignation.' };
      }
      const lastDay = new Date(proposedLastDay);
      if (Number.isNaN(lastDay.getTime())) {
        return {
          error: `"${proposedLastDay}" is not a valid date. Use an ISO date like "2026-07-31".`,
        };
      }

      try {
        const caller = await resignationCaller(h);
        const resignation = await caller.submit({ reason, proposedLastDay: lastDay });
        return {
          status: resignation.status,
          reason: resignation.reason,
          proposedLastDay: resignation.proposedLastDay,
          message: 'Your resignation was submitted.',
        };
      } catch (error) {
        return procedureError(error);
      }
    },
  });

  // Mirror of resignations.withdraw — withdraw your OWN still-pending
  // resignation. A user can only ever have one PENDING request, so we resolve
  // it implicitly rather than surface a raw id.
  tools.withdrawResignation = tool({
    description:
      'Withdraw the CURRENT user (your) own still-pending resignation, taking it back before it has been reviewed. Only a PENDING resignation can be withdrawn. Use for "withdraw my resignation", "cancel my notice", "I changed my mind about quitting".',
    inputSchema: z.object({}),
    needsApproval: true,
    execute: async () => {
      try {
        const caller = await resignationCaller(h);
        const pending = (await caller.mine()).find((row) => row.status === 'PENDING');
        if (!pending) return { error: 'You have no pending resignation to withdraw.' };
        const updated = await caller.withdraw({
          id: pending.id,
          expectedUpdatedAt: pending.updatedAt,
        });
        return { status: updated.status, message: 'Your resignation has been withdrawn.' };
      } catch (error) {
        return procedureError(error);
      }
    },
  });

  // Mirror of resignations.review — approve or decline someone's PENDING
  // resignation (HR / admin). Resource-level authz (PENDING, not your own, HR
  // may not review an admin) is enforced via the ABAC engine. Approval with a last working day
  // already due deactivates the account.
  if (h.isAdminOrHr) {
    tools.reviewResignation = tool({
      description:
        'Approve or decline a team member\'s pending resignation (HR / admin). Give the person\'s name, the decision, and — when approving — optionally their confirmed last working day (defaults to the proposed last day) and an optional note for them. The employee is emailed the outcome. Approval deactivates their account immediately if their last working day is already due. Use for "approve <name>\'s resignation", "decline the resignation from <name>".',
      inputSchema: z.object({
        person: z
          .string()
          .describe('The resigning team member\'s name, e.g. "Aisha" or "Aisha Khan"'),
        decision: z.enum(['APPROVED', 'DECLINED']).describe('Approve or decline the resignation'),
        lastWorkingDay: z
          .string()
          .nullish()
          .describe(
            'When APPROVING: the confirmed last working day as an ISO date. Defaults to the proposed last day.'
          ),
        note: z.string().max(2000).nullish().describe('Optional note shared with the employee'),
      }),
      needsApproval: true,
      execute: async ({ person, decision, lastWorkingDay, note }) => {
        if (!h.isAdminOrHr) {
          return { error: 'Reviewing resignations is restricted to HR and administrators.' };
        }

        const r = await h.resolvePerson(person, { includeInactive: true });
        if (r.kind === 'notfound') return { error: `No team member matches "${person}".` };
        if (r.kind === 'ambiguous')
          return { needsClarification: `Which one — ${r.candidates.join(', ')}?` };
        const target = r.value;

        let lastDay: Date | undefined;
        if (decision === 'APPROVED' && lastWorkingDay) {
          lastDay = new Date(lastWorkingDay);
          if (Number.isNaN(lastDay.getTime())) {
            return {
              error: `"${lastWorkingDay}" is not a valid date. Use an ISO date like "2026-07-31".`,
            };
          }
        }
        try {
          const caller = await resignationCaller(h);
          if (!(await h.can('resignation:readAll'))) {
            return { error: 'You do not have permission to read the resignation queue.' };
          }
          const pending = await h.db.resignation.findFirst({
            where: { userId: target.id, status: 'PENDING' },
            select: { id: true },
          });
          if (!pending) return { error: `${target.name} has no pending resignation to review.` };
          const updated = await caller.review({
            id: pending.id,
            decision,
            reviewNote: note ?? undefined,
            lastWorkingDay: lastDay,
          });
          return {
            person: target.name,
            decision: updated.status,
            lastWorkingDay: updated.lastWorkingDay,
            note: updated.reviewNote,
            message: `${target.name}'s resignation has been ${decision === 'APPROVED' ? 'approved' : 'declined'}.`,
          };
        } catch (error) {
          return procedureError(error);
        }
      },
    });
  }

  return tools;
}
