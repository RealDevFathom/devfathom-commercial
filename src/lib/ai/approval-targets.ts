import { invalidLeaveDates, selectPendingLeave } from './leave-selection';
import { normalizeEmail } from '@/lib/email-address';
import { assistantModuleGranted, norm, type AssistantHelpers } from './context';
import type { ApprovalSnapshot, ApprovalTarget } from './approval-scope';
import { assistantNoteAccess } from './tools/notes';

// The SDK has already parsed the tool-specific schema. Only selectors belong
// here, never free-form message bodies, passwords or other private content.
type Selectors = Partial<
  Record<
    | 'name'
    | 'id'
    | 'meeting'
    | 'title'
    | 'project'
    | 'projectId'
    | 'projectName'
    | 'milestone'
    | 'board'
    | 'column'
    | 'columnName'
    | 'clientName'
    | 'contactName'
    | 'person'
    | 'toPerson'
    | 'channel'
    | 'invoiceNumber'
    | 'taskId'
    | 'taskTitle'
    | 'labelName'
    | 'itemText'
    | 'startDate'
    | 'endDate'
    | 'requestId',
    string | null
  >
> & {
  email?: string;
  role?: 'ADMIN' | 'HR' | 'EMPLOYEE' | null;
  members?: string[];
  attendees?: string[];
  assignees?: string[];
  mention?: string[];
  shares?: { person: string }[];
};

const memberActions = new Set([
  'layOffMember',
  'setMemberStatus',
  'updateMember',
  'resetMemberPassword',
  'addPerformanceNote',
  'setLeaveStatus',
]);
const taskActions = new Set([
  'updateTask',
  'moveTask',
  'deleteTask',
  'setTaskAssignees',
  'addTaskComment',
  'toggleChecklistItem',
  'addLabelToTask',
  'removeLabelFromTask',
]);
const namedFields = { id: true, name: true, updatedAt: true } as const;
const titledFields = { id: true, title: true, updatedAt: true } as const;
const equals = (name: string) => ({ equals: name.trim(), mode: 'insensitive' as const });

class Unresolved extends Error {}

/**
 * Resolve under the actor's scope before presenting a card and again before
 * claiming it. The ledger binds the resulting identity and version. Tools still
 * run their own authorization and scope checks when the action executes.
 */
export async function resolveApprovalTargets(
  h: AssistantHelpers,
  tool: string,
  input: unknown
): Promise<ApprovalSnapshot> {
  const args = input as Selectors;
  const { db, ctx, isAdmin } = h;
  const userId = ctx.userId;
  const targets: ApprovalTarget[] = [];

  function one<T extends { id: string; name: string; updatedAt?: Date }>(
    kind: string,
    rows: T[],
    query?: string | null
  ) {
    const hits =
      query == null ? rows : rows.filter((row) => norm(query) && norm(row.name) === norm(query));
    if (hits.length !== 1)
      throw new Unresolved(
        `Provide one exact, accessible ${kind.toLowerCase()} name or identifier.`
      );
    const { id, name, updatedAt } = hits[0];
    targets.push({ kind, id, name, updatedAt });
    return hits[0];
  }

  try {
    if (tool === 'inviteMember') {
      if (
        !isAdmin ||
        !args.email ||
        !(await h.can('team:setRole', { type: 'User', targetRole: args.role ?? 'EMPLOYEE' }))
      )
        throw new Unresolved('This invitation is unavailable.');
      const account = await db.user.findFirst({
        where: { email: normalizeEmail(args.email) },
        select: {
          ...namedFields,
          status: true,
          invitation: { select: { id: true, updatedAt: true } },
        },
      });
      // An empty snapshot binds a new invite. Reissuing also overwrites the
      // pending profile and replaces its link, so bind both versions.
      if (account) {
        if (account.status !== 'INVITED' || !(await h.can('team:view')))
          throw new Unresolved('This address is unavailable for invitation.');
        one('Pending member', [account]);
        if (account.invitation)
          targets.push({ kind: 'Invitation', name: 'Replace pending link', ...account.invitation });
      }
      return { targets };
    }
    if (tool === 'requestLeave') {
      const error = invalidLeaveDates(args);
      if (error) return { targets: [], error };
    }
    const existingMember = tool === 'removeProjectMember' || tool === 'setProjectMemberRole';
    const project = args.project ?? args.projectName;
    if (project || args.projectId) {
      if (!assistantModuleGranted(ctx, 'projects'))
        throw new Unresolved('Projects are unavailable.');
      const rows = await db.project.findMany({
        where: {
          ...(!isAdmin && { members: { some: { userId } } }),
          ...(args.projectId && { id: args.projectId }),
          ...(project && { name: equals(project) }),
        },
        select: namedFields,
        take: 2,
      });
      const projectId = one('Project', rows, project).id;
      if (tool === 'addProjectMember') {
        if (!(await h.canManageProject(projectId)))
          throw new Unresolved('Only a project lead or admin may add members.');
        // Adding someone who already belongs to the project changes their role.
        // Bind presence or absence as well as the identity and current role.
        const directory = await h.can('team:view');
        const candidates = await db.user.findMany({
          where: {
            ...(!directory && { id: userId }),
            status: { not: 'INACTIVE' },
            name: equals(args.person!),
          },
          select: namedFields,
          take: 2,
        });
        const member = one('Member', candidates, args.person);
        const membership = await db.projectMember.findUnique({
          where: { projectId_userId: { projectId, userId: member.id } },
          select: { id: true, role: true },
        });
        if (membership)
          targets.push({ kind: 'Membership', id: membership.id, name: membership.role });
        return { targets };
      }
      if (existingMember) {
        // Project membership, including inactive people, is the write scope.
        // A duplicate name elsewhere in the directory is irrelevant.
        const self =
          tool === 'removeProjectMember' && ['me', 'myself', 'i'].includes(norm(args.person!));
        const members = await db.projectMember.findMany({
          where: { projectId, ...(self ? { userId } : { user: { name: equals(args.person!) } }) },
          select: { id: true, role: true, userId: true, user: { select: { name: true } } },
          take: 2,
        });
        const member = one(
          'Project member',
          members.map((m) => ({
            id: m.userId,
            name: m.user.name,
            membershipId: m.id,
            role: m.role,
          })),
          self ? null : args.person
        );
        if (
          (tool === 'setProjectMemberRole' || member.id !== userId) &&
          !(await h.canManageProject(projectId))
        )
          throw new Unresolved('Only a project lead or admin may change this membership.');
        targets.push({ kind: 'Membership', id: member.membershipId, name: member.role });
      }
      if (args.milestone) {
        one(
          'Milestone',
          await db.milestone.findMany({
            where: { projectId, name: equals(args.milestone) },
            select: namedFields,
            take: 2,
          }),
          args.milestone
        );
      }
      if (
        [
          'deleteBoard',
          'createColumn',
          'updateColumn',
          'deleteColumn',
          'reorderColumns',
          'createTask',
          'createLabel',
        ].includes(tool)
      ) {
        const board = one(
          'Board',
          await db.board.findMany({
            where: { projectId, ...(args.board && { name: equals(args.board) }) },
            select: namedFields,
            take: 2,
          }),
          args.board
        );
        const columnName = args.column ?? args.columnName;
        if (columnName || tool === 'createTask') {
          const columns = await db.column.findMany({
            where: { boardId: board.id },
            select: namedFields,
            orderBy: [{ order: 'asc' }, { id: 'asc' }],
          });
          if (columnName) one('Column', columns, columnName);
          else {
            const defaults = columns.filter((c) => norm(c.name) === 'to do');
            one('Column', defaults.length ? defaults : columns.slice(0, 1));
          }
        }
      }
    }

    if (taskActions.has(tool)) {
      if (!args.taskId && !args.taskTitle)
        throw new Unresolved('Provide an exact task title or ID.');
      const rows = await db.task.findMany({
        where: {
          ...h.taskVisibility(),
          ...(args.taskId && { id: args.taskId }),
          ...(args.taskTitle && { title: equals(args.taskTitle) }),
        },
        select: { ...titledFields, column: { select: { boardId: true } } },
        take: 2,
      });
      const task = one(
        'Task',
        rows.map((row) => ({ ...row, name: row.title })),
        args.taskTitle
      );
      if (args.labelName) {
        one(
          'Label',
          await db.label.findMany({
            where: { boardId: task.column.boardId, name: equals(args.labelName) },
            select: { id: true, name: true },
            take: 2,
          }),
          args.labelName
        );
      }
      if (args.columnName) {
        one(
          'Column',
          await db.column.findMany({
            where: { boardId: task.column.boardId, name: equals(args.columnName) },
            select: namedFields,
            take: 2,
          }),
          args.columnName
        );
      }
      if (args.itemText) {
        const items = await db.taskChecklistItem.findMany({
          where: { checklist: { taskId: task.id }, text: equals(args.itemText) },
          select: { id: true, text: true, completed: true },
          take: 2,
        });
        one(
          'Checklist item',
          items
            .filter((row) => norm(row.text) === norm(args.itemText!))
            .map((row) => ({
              ...row,
              name: row.text + (row.completed ? ' (complete)' : ' (open)'),
            }))
        );
      }
    }

    const client = ['deleteClient', 'updateClient'].includes(tool) ? args.name : args.clientName;
    if (client) {
      if (!assistantModuleGranted(ctx, 'clients')) throw new Unresolved('Clients are unavailable.');
      const clientId = one(
        'Client',
        await db.client.findMany({
          where: {
            name: equals(client),
            ...(!isAdmin && { projects: { some: { members: { some: { userId } } } } }),
          },
          select: namedFields,
          take: 2,
        }),
        client
      ).id;
      if (args.contactName)
        one(
          'Contact',
          await db.clientContact.findMany({
            where: { clientId, name: equals(args.contactName) },
            select: namedFields,
            take: 2,
          }),
          args.contactName
        );
    }
    if (args.meeting) {
      const rows = await db.meeting.findMany({
        where: {
          title: equals(args.meeting),
          ...(!isAdmin && { OR: [{ createdById: userId }, { attendees: { some: { userId } } }] }),
        },
        select: titledFields,
        take: 2,
      });
      one(
        'Meeting',
        rows.map((row) => ({ ...row, name: row.title })),
        args.meeting
      );
    }
    if (['deleteNote', 'updateNote', 'setNoteShares'].includes(tool)) {
      const access = await assistantNoteAccess(h);
      const rows = await db.note.findMany({
        where: { AND: [access.where, { title: equals(args.title!) }] },
        select: titledFields,
        take: 2,
      });
      one(
        'Note',
        rows.map((row) => ({ ...row, name: row.title })),
        args.title
      );
    }
    if (tool === 'sendMessage' && Boolean(args.toPerson) === Boolean(args.channel))
      throw new Unresolved('Choose either a channel or one person to message.');
    if (args.channel) {
      const channels = await db.channel.findMany({
        where: {
          isArchived: false,
          type: { not: 'DM' },
          members: { some: { userId } },
          name: equals(args.channel),
        },
        // Every new message bumps channel.updatedAt. Check identity, archive
        // state and current membership without treating activity as a rename.
        select: { id: true, name: true },
        take: 2,
      });
      const channel = one(
        'Channel',
        channels.map((row) => ({ id: row.id, name: row.name ?? '' })),
        args.channel
      );
      if (args.mention?.length) {
        const members = await db.channelMember.findMany({
          where: { channelId: channel.id },
          select: { userId: true, user: { select: { name: true } } },
        });
        const rows = members.map((m) => ({ id: m.userId, name: m.user.name }));
        for (const name of new Set(args.mention)) {
          if (one('Channel member', rows, name).id === userId)
            throw new Unresolved('You cannot mention yourself.');
        }
      }
    } else if (args.toPerson && args.mention?.some((name) => norm(name) !== norm(args.toPerson!))) {
      throw new Unresolved('Only the direct-message recipient can be mentioned.');
    }

    const names = [
      memberActions.has(tool) && args.name,
      !existingMember && args.person,
      args.toPerson,
      ...(args.attendees ?? []),
      ...(args.members ?? []),
      ...(args.assignees ?? []),
      ...(args.shares ?? []).map((s) => s.person),
    ].filter((name): name is string => typeof name === 'string');
    if (names.length) {
      const directory = await h.can('team:view');
      const includeInactive =
        memberActions.has(tool) || ['reviewResignation', 'setNoteShares'].includes(tool);
      const users = await db.user.findMany({
        where: {
          ...(!directory && { id: userId }),
          ...(!includeInactive && { status: { not: 'INACTIVE' } }),
          OR: Array.from(new Set(names), (name) => ({ name: equals(name) })),
        },
        select: namedFields,
      });
      for (const name of new Set(names)) {
        if (args.assignees && ['me', 'myself', 'my', 'i'].includes(norm(name))) {
          targets.push({ kind: 'Member', id: userId, name: ctx.name ?? 'you' });
          continue;
        }
        if (!users.some((user) => norm(name) === norm(user.name))) {
          return { targets: [], error: 'No accessible team member has that exact name.' };
        }
        const member = one('Member', users, name);
        if (tool === 'setLeaveStatus') {
          if (!(await h.can('leave:approve')) || member.id === userId)
            throw new Unresolved('This leave decision is unavailable.');
          const selection = await selectPendingLeave(h, member.id, args);
          if (!selection.request)
            throw new Unresolved(selection.error ?? selection.needsClarification);
          one('Leave request', [selection.request]);
        }
      }
    }

    if (tool === 'withdrawResignation') {
      const rows = await db.resignation.findMany({
        where: { userId, status: 'PENDING' },
        select: { id: true, updatedAt: true, proposedLastDay: true },
        take: 2,
      });
      one(
        'Resignation',
        rows.map((r) => ({ ...r, name: r.proposedLastDay.toISOString().slice(0, 10) }))
      );
    }
    if (tool === 'updateInvoiceStatus') {
      const rows = await db.invoice.findMany({
        where: { invoiceNumber: equals(args.invoiceNumber!) },
        select: { id: true, updatedAt: true, invoiceNumber: true },
        take: 2,
      });
      one(
        'Invoice',
        rows.map((row) => ({ ...row, name: row.invoiceNumber })),
        args.invoiceNumber
      );
    }
    if (['deleteTransaction', 'updateTransaction'].includes(tool)) {
      const row = await db.transaction.findUnique({
        where: { id: args.id! },
        select: { id: true, description: true, amount: true, currency: true, updatedAt: true },
      });
      one(
        'Transaction',
        row ? [{ ...row, name: `${row.description} · ${row.currency} ${row.amount}` }] : []
      );
    }
    if (tool === 'deleteRecurringExpense') {
      const row = await db.recurringExpense.findUnique({
        where: { id: args.id! },
        select: { ...namedFields, amount: true, currency: true, interval: true },
      });
      one(
        'Recurring expense',
        row
          ? [{ ...row, name: `${row.name} · ${row.currency} ${row.amount} / ${row.interval}` }]
          : []
      );
    }
    return { targets };
  } catch (error) {
    if (error instanceof Unresolved) return { targets: [], clarification: error.message };
    throw error;
  }
}
