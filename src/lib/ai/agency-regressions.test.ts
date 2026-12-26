/** @vitest-environment node */
import { z } from 'zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createActionLedgerContext,
  recordProposal,
  type ActionRecord,
  type ApprovalRequestPart,
} from './action-ledger';
import { resolveApprovalTargets } from './approval-targets';
import { buildAssistantTools, type AssistantContext } from './tools';
import { createAssistantHelpers, DONE_COLUMNS, resolveNamed } from './context';
import { buildPeopleTools } from './tools/people';
import { buildInsightsTools } from './tools/insights';
import { buildClientsTools } from './tools/clients';
import { buildMeetingsTools } from './tools/meetings';
import { buildNotesTools } from './tools/notes';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const db = vi.hoisted(() => ({
  project: { findMany: vi.fn(), delete: vi.fn() },
  user: { findMany: vi.fn(), findFirst: vi.fn() },
  organizationDepartment: { findFirst: vi.fn() },
  $transaction: vi.fn(),
  reissue: vi.fn(),
  sendEmail: vi.fn(),
  task: { findMany: vi.fn() },
  meeting: { findMany: vi.fn() },
  note: { findMany: vi.fn() },
  client: { findMany: vi.fn() },
  transaction: { findUnique: vi.fn() },
  allowed: vi.fn(),
}));

vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: () => db }));
vi.mock('@/lib/abac', async (original) => ({
  ...(await original<typeof import('@/lib/abac')>()),
  can: db.allowed,
}));
vi.mock('@/lib/tenancy/invite-url', () => ({
  tenantInviteOrigin: async () => 'https://app.example.test',
}));
vi.mock('@/lib/member-invitation', async (original) => ({
  ...(await original<typeof import('@/lib/member-invitation')>()),
  reissueMemberInvitation: db.reissue,
}));
vi.mock('@/lib/email', () => ({
  sendEmail: db.sendEmail,
  templates: { inviteMember: () => ({ subject: 'Test', html: '', text: '' }) },
}));
vi.mock('@/server/audit', () => ({ recordAudit: vi.fn() }));
vi.mock('@/server/activity', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/notifications', () => ({ notify: vi.fn() }));

const actor: AssistantContext = {
  organizationId: 'org',
  userId: 'owner',
  role: 'ADMIN',
  vertical: 'AGENCY',
  enabledModules: ['hr', 'clients', 'projects', 'notes', 'finance', 'chat', 'meetings', 'audit'],
};
const options = { toolCallId: 'call', messages: [], context: {} };
const west = { id: 'west', name: 'Acme West', updatedAt: new Date('2027-03-01') };
const mona = { id: 'mona', name: 'Mona Khan' };
const today = new Date('2027-03-03T20:00:00Z');
function helpers(store: unknown) {
  const h = createAssistantHelpers(actor, store as ScopedDb);
  return { ...h, now: () => today };
}

beforeEach(() => {
  vi.resetAllMocks();
  db.allowed.mockResolvedValue(true);
  db.project.findMany.mockResolvedValue([west]);
  db.client.findMany.mockResolvedValue([west]);
  db.note.findMany.mockResolvedValue([{ ...west, title: west.name }]);
  db.meeting.findMany.mockResolvedValue([{ ...west, title: west.name }]);
  db.task.findMany.mockResolvedValue([{ ...west, title: west.name }]);
  db.user.findMany.mockResolvedValue([mona]);
});

async function propose(name: string, input: unknown) {
  let row: ActionRecord | null = null;
  const ledger = createActionLedgerContext(
    actor,
    { NODE_ENV: 'test' },
    {
      insertProposal: async (record) => {
        row = { ...record, status: 'PROPOSED', result: null };
      },
      find: async () => row,
      claim: async () => true,
      finish: async (_, status, result) => {
        if (row) Object.assign(row, { status, result });
      },
    }
  );
  const tools = buildAssistantTools(actor, { ledger });
  const part: ApprovalRequestPart = {
    type: 'tool-approval-request',
    approvalId: 'approval',
    toolCall: { toolName: name, toolCallId: options.toolCallId, input },
  };
  await recordProposal(ledger, part);
  return { reason: part.reason, execute: async () => tools[name].execute!(input, options) };
}

describe('confirmation targets', () => {
  it.each([
    ['deleteProject', { project: 'Acme East' }],
    ['deleteClient', { name: 'Acme East' }],
    ['deleteMeeting', { meeting: 'Acme East' }],
    ['deleteNote', { title: 'Acme East' }],
    ['deleteTask', { taskTitle: 'Acme East' }],
    ['sendMessage', { toPerson: 'Sara Khan', text: 'Private message' }],
    ['resetMemberPassword', { name: 'Sara Khan' }],
  ] as const)('blocks a near match before approval of %s', async (name, input) => {
    const card = await propose(name, input);
    expect(card.reason).toMatch(/^Cannot confirm: /);
    expect(card.reason).not.toMatch(/West|Mona/);
    expect(await card.execute()).toSatisfy(
      (result: Record<string, unknown>) => !!(result.error || result.needsClarification)
    );
    expect(db.project.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['replacement', [{ ...west, id: 'new' }]],
    ['renamed', [{ ...west, name: 'Acme North' }]],
    ['modified', [{ ...west, updatedAt: new Date('2027-03-02') }]],
    ['new duplicate', [west, { ...west, id: 'new' }]],
    ['no longer accessible', []],
  ])('refuses a %s after the card was shown', async (_, rows) => {
    const card = await propose('deleteProject', { project: west.name });
    expect(card.reason).toBe('Project: Acme West (west)');
    db.project.findMany.mockResolvedValue(rows);
    await expect(card.execute()).resolves.toHaveProperty('error');
    expect(db.project.delete).not.toHaveBeenCalled();
  });

  it('rejects a last-minute substitution between verification and the actual write', async () => {
    const card = await propose('deleteProject', { project: west.name });
    db.project.findMany.mockResolvedValueOnce([west]).mockResolvedValue([{ ...west, id: 'other' }]);
    await expect(card.execute()).resolves.toHaveProperty('error');
    expect(db.project.delete).not.toHaveBeenCalled();
  });

  it('writes once using both id and version, then replays even though the target vanished', async () => {
    const card = await propose('deleteProject', { project: 'acme west' });
    await expect(card.execute()).resolves.toEqual({ deleted: west.name });
    expect(db.project.delete).toHaveBeenCalledWith({
      where: { id: west.id, updatedAt: west.updatedAt },
    });
    db.project.findMany.mockResolvedValue([]);
    await expect(card.execute()).resolves.toEqual({ deleted: west.name });
    expect(db.project.delete).toHaveBeenCalledTimes(1);
  });

  it('binds channel identity and membership without invalidating on chat activity', async () => {
    const query = vi.fn().mockResolvedValue([{ id: 'room', name: 'general', updatedAt: today }]);
    const h = helpers({ channel: { findMany: query } });
    const preview = () =>
      resolveApprovalTargets(h, 'sendMessage', { channel: 'general', text: 'hello' });
    const first = await preview();
    expect(first.targets).toMatchObject([{ kind: 'Channel', id: 'room', name: 'general' }]);
    expect(query.mock.calls[0][0].where).toMatchObject({
      isArchived: false,
      type: { not: 'DM' },
      members: { some: { userId: actor.userId } },
    });
    query.mockResolvedValue([{ id: 'room', name: 'general', updatedAt: new Date(+today + 60000) }]);
    await expect(preview()).resolves.toEqual(first);
    query.mockResolvedValue([]);
    await expect(preview()).resolves.toHaveProperty('clarification');
  });

  it.each(['removeProjectMember', 'setProjectMemberRole'])(
    'scopes %s to the current project including inactive members',
    async (name) => {
      const members = vi
        .fn()
        .mockResolvedValue([
          { id: 'join', role: 'MEMBER', userId: 'former', user: { name: 'Former Member' } },
        ]);
      const h = helpers({
        project: db.project,
        projectMember: { findMany: members },
        user: db.user,
      });
      const snapshot = await resolveApprovalTargets(h, name, {
        project: west.name,
        person: 'Former Member',
      });
      expect(snapshot.targets).toContainEqual(
        expect.objectContaining({ kind: 'Project member', id: 'former' })
      );
      expect(members.mock.calls[0][0].where).toEqual({
        projectId: 'west',
        user: { name: { equals: 'Former Member', mode: 'insensitive' } },
      });
      expect(db.user.findMany).not.toHaveBeenCalled();
    }
  );

  it('checks every mention against the chosen channel, including changes after approval', async () => {
    const members = vi.fn().mockResolvedValue([{ userId: 'member', user: { name: 'Mona Khan' } }]);
    const h = helpers({
      channel: { findMany: async () => [{ id: 'room', name: 'team' }] },
      channelMember: { findMany: members },
    });
    const preview = () =>
      resolveApprovalTargets(h, 'sendMessage', { channel: 'team', mention: ['Mona Khan'] });
    expect((await preview()).targets).toContainEqual(
      expect.objectContaining({ kind: 'Channel member', id: 'member' })
    );
    expect(members.mock.calls[0][0].where).toEqual({ channelId: 'room' });
    members.mockResolvedValue([]);
    await expect(preview()).resolves.toHaveProperty('clarification');
    await expect(
      resolveApprovalTargets(h, 'sendMessage', { toPerson: 'Mona Khan', mention: ['Drew'] })
    ).resolves.toHaveProperty('clarification');
  });

  it('displays financial identity only after checking the live admin grant', async () => {
    db.transaction.findUnique.mockResolvedValue({
      id: 'tx',
      description: 'Travel',
      amount: 500,
      currency: 'PKR',
    });
    expect((await propose('deleteTransaction', { id: 'tx' })).reason).toBe(
      'Transaction: Travel · PKR 500 (tx)'
    );
    db.allowed.mockResolvedValue(false);
    const denied = await propose('deleteTransaction', { id: 'tx' });
    expect(denied.reason).toMatch(/^Cannot confirm: /);
    expect(denied.reason).not.toContain('Travel');
    expect(db.transaction.findUnique).toHaveBeenCalledTimes(1);
  });

  it('prefers a unique exact label and leaves duplicate exact labels ambiguous', () => {
    const labels = [
      { id: '1', name: 'Urgent' },
      { id: '2', name: 'Urgent QA' },
    ];
    expect(resolveNamed('urgent QA', labels)).toMatchObject({ kind: 'resolved', value: labels[1] });
    expect(resolveNamed('urgent QA', [...labels, { id: '3', name: 'URGENT QA' }])).toMatchObject({
      kind: 'ambiguous',
    });
  });
});

describe('invitation confirmations', () => {
  const input = {
    name: 'Alex',
    email: ' Alex@Example.test ',
    title: 'Designer',
    department: 'DESIGN',
  };
  const pending = {
    id: 'member',
    name: 'Alex',
    status: 'INVITED',
    updatedAt: today,
    invitation: { id: 'link', updatedAt: today },
  };
  beforeEach(() => {
    db.organizationDepartment.findFirst.mockResolvedValue({ id: 'dept' });
    db.user.findFirst.mockResolvedValue(pending);
  });

  it.each([
    ['new account before approval', null, pending],
    ['withdrawn account', pending, null],
    ['replacement account', pending, { ...pending, id: 'new' }],
    ['profile change', pending, { ...pending, updatedAt: new Date(+today + 1) }],
    [
      'replacement link',
      pending,
      { ...pending, invitation: { ...pending.invitation, updatedAt: new Date(+today + 1) } },
    ],
  ] as const)('rejects a %s before writing or notifying', async (_, before, after) => {
    db.user.findFirst.mockResolvedValueOnce(before).mockResolvedValue(after);
    const card = await propose('inviteMember', input);
    await expect(card.execute()).resolves.toMatchObject({
      error: expect.stringContaining('target changed'),
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.sendEmail).not.toHaveBeenCalled();
  });

  it('never turns a new invitation into a reissue after the ledger has claimed it', async () => {
    db.user.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const card = await propose('inviteMember', input);
    await expect(card.execute()).resolves.toMatchObject({
      error: expect.stringContaining('invitation has changed'),
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.sendEmail).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'checks the account and pending link under lock before reissue (current=%s)',
    async (current) => {
      const tx = {
        $queryRaw: vi.fn(),
        user: {
          findFirst: vi.fn().mockResolvedValue(current ? { id: pending.id } : null),
          update: vi.fn().mockResolvedValue(pending),
        },
      };
      db.$transaction.mockImplementation(async (work) => work(tx));
      const card = await propose('inviteMember', input);
      expect(card.reason).toContain('Pending member: Alex (member)');
      expect(card.reason).toContain('Replace pending link');
      expect(db.user.findFirst.mock.calls[0][0].where).toEqual({ email: 'alex@example.test' });
      const result = await card.execute();
      expect(tx.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: pending.id,
            status: 'INVITED',
            email: 'alex@example.test',
            updatedAt: today,
            invitation: { is: pending.invitation },
          },
        })
      );
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.user.findFirst.mock.invocationCallOrder[0]
      );
      if (current) {
        expect(result).toMatchObject({ email: 'alex@example.test', emailed: true });
        expect(tx.user.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ id: pending.id, updatedAt: today }),
          })
        );
        expect(db.sendEmail).toHaveBeenCalledOnce();
      } else {
        expect(result).toHaveProperty('error');
        expect(tx.user.update).not.toHaveBeenCalled();
        expect(db.reissue).not.toHaveBeenCalled();
        expect(db.sendEmail).not.toHaveBeenCalled();
      }
    }
  );

  it('checks permission before looking up the email', async () => {
    db.allowed.mockResolvedValue(false);
    expect((await propose('inviteMember', input)).reason).toMatch(/^Cannot confirm:/);
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });
});

describe('employee requests and HR decisions', () => {
  it.each([
    ['Show tasks for Power Grid', 'searchTasks'],
    ['Show my paid leave requests', 'getLeaveOverview'],
    ['Show my open tasks', 'listMyTasks'],
  ])('keeps tools on a new topic after an unsupported or restricted turn: %s', (current, name) => {
    for (const previous of ['Company logo', 'Show revenue']) {
      const tools = buildAssistantTools(
        { ...actor, role: 'EMPLOYEE' },
        { hint: previous + ' \n ' + current, latestUserText: current }
      );
      expect(tools).toHaveProperty(name);
    }
  });
  it.each(['Show income', 'اس مہینے کے اخراجات دکھائیں'])(
    'routes authorized finance questions: %s',
    (hint) => {
      expect(buildAssistantTools(actor, { hint })).toHaveProperty('getFinanceSummary');
    }
  );
  it('rejects rollover dates and includes the workspace calendar day through midnight', async () => {
    const leaveRequest = { create: vi.fn(), findMany: vi.fn().mockResolvedValue([]) };
    const tools = buildPeopleTools(
      helpers({
        organization: { findUnique: async () => ({ timezone: 'Asia/Karachi' }) },
        leaveRequest,
      })
    );
    await expect(
      tools.requestLeave.execute!(
        { type: 'SICK', startDate: '2027-02-29', endDate: '2027-03-02' },
        options
      )
    ).resolves.toHaveProperty('error');
    expect(leaveRequest.create).not.toHaveBeenCalled();
    await tools.getLeaveOverview.execute!({}, options);
    expect(leaveRequest.findMany.mock.calls[0][0].where.endDate.gte).toEqual(
      new Date('2027-03-04')
    );
  });
  it('accepts request ID and exact dates and restricts the decision to a pending row', async () => {
    const request = {
      id: 'second',
      userId: mona.id,
      status: 'APPROVED',
      type: 'SICK',
      startDate: new Date('2027-03-05'),
      endDate: new Date('2027-03-06'),
    };
    const leaveRequest = {
      findMany: vi.fn().mockResolvedValue([request]),
      update: vi.fn().mockResolvedValue(request),
    };
    const tool = buildPeopleTools(helpers({ user: db.user, leaveRequest })).setLeaveStatus;
    const input = {
      name: mona.name,
      status: 'APPROVED',
      requestId: request.id,
      startDate: '2027-03-05',
      endDate: '2027-03-06',
    };
    if (!(tool.inputSchema instanceof z.ZodObject)) throw new Error('Expected a Zod object');
    expect(tool.inputSchema.parse(input)).toEqual(input);
    await tool.execute!(input, options);
    expect(leaveRequest.findMany.mock.calls[0][0].where).toEqual({
      id: request.id,
      userId: mona.id,
      status: 'PENDING',
      startDate: request.startDate,
      endDate: request.endDate,
    });
    expect(leaveRequest.update.mock.calls[0][0].where).toMatchObject({
      id: request.id,
      status: 'PENDING',
    });
  });
});

describe('Agency records and summaries', () => {
  it('replaces or clears note shares only inside a callback transaction', async () => {
    const note = {
      id: 'note',
      title: 'Runbook',
      visibility: 'SHARED',
      authorId: actor.userId,
      updatedAt: today,
    };
    const tx = {
      note: { update: vi.fn().mockResolvedValue(note) },
      noteShare: {
        findMany: vi.fn().mockResolvedValue([{ userId: 'drew' }]),
        deleteMany: vi.fn(),
        createMany: vi.fn(),
      },
      noteMention: { deleteMany: vi.fn() },
    };
    const transaction = vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx));
    const tool = buildNotesTools(
      helpers({
        note: { findMany: async () => [note], findUnique: async () => note },
        user: db.user,
        $transaction: transaction,
      })
    ).setNoteShares;
    await tool.execute!(
      { title: note.title, shares: [{ person: mona.name, permission: 'EDIT' }] },
      options
    );
    await tool.execute!({ title: note.title, shares: [] }, options);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(tx.noteShare.deleteMany).toHaveBeenCalledTimes(2);
    expect(tx.noteShare.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ noteId: 'note', userId: mona.id, permission: 'EDIT' }],
    });
  });
  it('keeps every monetary aggregate grouped by currency', async () => {
    const money = [
      { currency: 'USD', amount: 100 },
      { currency: 'PKR', amount: 28000 },
    ];
    const grouped = money.map(({ currency, amount }) => ({
      currency,
      _sum: { amount, total: amount },
      _count: 1,
    }));
    const h = helpers({
      task: { count: async () => 0, findMany: async () => [] },
      project: { count: async () => 0 },
      meeting: { findMany: async () => [] },
      leaveRequest: { count: async () => 0 },
      organization: { findUnique: async () => ({ timezone: 'UTC' }) },
      invoice: { groupBy: async () => grouped, count: async () => 2 },
      transaction: { groupBy: async () => grouped },
      client: {
        findMany: db.client.findMany,
        findUnique: async () => ({
          contacts: [],
          invoices: money.map((row) => ({ ...row, total: row.amount, status: 'SENT' })),
        }),
      },
    });
    const tools = buildInsightsTools(h);
    await expect(tools.getOverview.execute!({}, options)).resolves.toMatchObject({
      company: { outstandingInvoices: { count: 2, byCurrency: money } },
    });
    await expect(tools.getDashboardStats.execute!({}, options)).resolves.toMatchObject({
      revenueThisMonthByCurrency: money,
      expensesThisMonthByCurrency: money,
    });
    await expect(
      buildClientsTools(h).getClient.execute!({ name: west.name }, options)
    ).resolves.toMatchObject({ invoices: { outstandingByCurrency: money } });
  });
  it('excludes all completed columns from open and overdue counts for both scopes', async () => {
    for (const isAdmin of [false, true]) {
      const query = vi.fn().mockResolvedValue(isAdmin ? [] : 0);
      const h = helpers({ task: { count: query, findMany: query }, user: db.user });
      await buildInsightsTools({ ...h, isAdmin }).getTeamWorkload.execute!({}, options);
      expect(query.mock.calls.map(([arg]) => arg.where.column.name)).toEqual([
        { notIn: DONE_COLUMNS },
        { notIn: DONE_COLUMNS },
        { in: DONE_COLUMNS },
      ]);
    }
  });
  it('expands actual meeting slots, honors cancellation and uses moved times', async () => {
    const series = {
      title: 'Weekly',
      startTime: new Date('2027-03-01T10:00Z'),
      endTime: new Date('2027-03-01T11:00Z'),
      recurrenceRule: 'FREQ=WEEKLY',
      timezone: 'UTC',
      attendees: [],
      occurrences: [],
    };
    const query = vi.fn().mockResolvedValue([series]);
    const list = buildMeetingsTools(helpers({ meeting: { findMany: query } })).listMeetings;
    await expect(list.execute!({ withinDays: 1 }, options)).resolves.toEqual([]);
    await expect(list.execute!({ withinDays: 7 }, options)).resolves.toMatchObject([
      { startTime: new Date('2027-03-08T10:00Z') },
    ]);
    const instance = {
      seriesSlotStart: new Date('2027-03-08T10:00Z'),
      scheduledStart: new Date('2027-03-04T10:00Z'),
      scheduledEnd: new Date('2027-03-04T11:00Z'),
    };
    query.mockResolvedValue([{ ...series, occurrences: [{ ...instance, status: 'CANCELLED' }] }]);
    await expect(list.execute!({ withinDays: 7 }, options)).resolves.toEqual([]);
    query.mockResolvedValue([{ ...series, occurrences: [{ ...instance, status: 'SCHEDULED' }] }]);
    await expect(list.execute!({ withinDays: 7 }, options)).resolves.toMatchObject([
      { startTime: instance.scheduledStart },
    ]);
  });
});
