import { describe, expect, it, vi } from 'vitest';
import { createAssistantHelpers } from '@/lib/ai/context';
import { ALL_VERTICALS, isRestaurantVertical } from '@/lib/vertical-catalog';
import { noteAccess } from '@/lib/notes/access';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { buildClientsTools } from './clients';
import { buildFinanceTools } from './finance';
import { buildInsightsTools } from './insights';
import { buildNotesTools } from './notes';
import { buildProjectsTools } from './projects';

const call = { toolCallId: 'scope', messages: [], context: {} };

function fixture(
  vertical: (typeof ALL_VERTICALS)[number],
  enabledModules: string[],
  role = 'ADMIN'
) {
  const actor = {
    role,
    status: 'ACTIVE',
    organizationRole: null,
    permissionOverrides: [{ capability: 'team:view', effect: 'DENY' }],
  };
  const db = {
    user: {
      findFirst: vi.fn().mockResolvedValue(actor),
      findUnique: vi.fn().mockResolvedValue(actor),
      findMany: vi.fn().mockResolvedValue([]),
    },
    pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([{ branchId: 'assigned' }]) },
    project: { findMany: vi.fn().mockResolvedValue([]) },
    client: {
      findMany: vi.fn().mockResolvedValue([{ id: 'company', name: 'Company' }]),
      findUnique: vi.fn().mockResolvedValue({ name: 'Company', contacts: [] }),
    },
    note: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'shared',
          title: 'Shared',
          visibility: 'TEAM',
          author: { name: 'Author' },
          contentText: 'A note',
          projectId: 'private-project',
          clientId: 'company',
        },
      ]),
      findUnique: vi.fn().mockResolvedValue({
        id: 'shared',
        authorId: 'someone-else',
        visibility: 'TEAM',
        shares: [{ userId: 'viewer', permission: 'VIEW' }],
      }),
    },
    invoice: {
      findMany: vi.fn().mockResolvedValue([{ id: 'inv', invoiceNumber: 'INV-12' }]),
      findUnique: vi.fn().mockResolvedValue({
        invoiceNumber: 'INV-12',
        billingName: 'Desk hire',
        billingEmail: 'bookings@example.com',
      }),
    },
    auditLog: { findMany: vi.fn().mockResolvedValue([]) },
    activity: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const helpers = createAssistantHelpers(
    {
      userId: 'viewer',
      organizationId: 'workspace',
      vertical,
      enabledModules,
      role,
      status: 'ACTIVE',
    },
    db as unknown as ScopedDb
  );
  return { db, helpers };
}

describe('assistant shared data access', () => {
  it('shows only the primary contact on a linked invoice when Clients is licensed', async () => {
    const { db, helpers } = fixture('HOSPITALITY', ['finance', 'clients']);
    const primary = { name: 'Accounts', email: 'accounts@example.test' };
    db.invoice.findUnique.mockResolvedValue({
      invoiceNumber: 'INV-12',
      billingName: 'Original name',
      client: { name: 'New name', contacts: [primary] },
    });
    const details = await buildFinanceTools(helpers).getInvoice.execute!(
      { invoiceNumber: 'INV-12' },
      call
    );
    expect(details).toMatchObject({ client: 'Original name', clientContact: primary });
    expect(db.invoice.findUnique.mock.calls[0][0].include.client.select.contacts).toEqual({
      where: { isPrimary: true },
      take: 1,
      select: { name: true, email: true },
    });
  });

  it.each([undefined, null, 'UNKNOWN', ...ALL_VERTICALS])(
    'derives team-wide note access from the registered vertical and branch authority for %s',
    async (vertical) => {
      const { helpers } = fixture('HOSPITALITY', ['notes'], 'EMPLOYEE');
      const access = await noteAccess(
        helpers.db,
        'workspace',
        'viewer',
        vertical,
        async () => false
      );
      expect(access.teamWide).toBe(
        ALL_VERTICALS.some(
          (known) => known === vertical && known !== 'PHARMACY' && !isRestaurantVertical(known)
        )
      );
    }
  );

  it.each(ALL_VERTICALS)('uses only licensed records in %s standalone tools', async (vertical) => {
    const finance = fixture(vertical, ['finance']);
    const details = await buildFinanceTools(finance.helpers).getInvoice.execute!(
      { invoiceNumber: 'INV-12' },
      call
    );
    expect(details).toMatchObject({
      client: 'Desk hire',
      project: null,
      clientContact: { name: 'Desk hire', email: 'bookings@example.com' },
    });
    expect(finance.db.invoice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: { project: false, client: false },
      })
    );

    const clients = fixture(vertical, ['clients']);
    const client = await buildClientsTools(clients.helpers).getClient.execute!(
      { name: 'Company' },
      call
    );
    expect(client).toMatchObject({ name: 'Company', projects: undefined, invoices: undefined });
    expect(clients.db.client.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ projects: false, invoices: false }),
      })
    );

    const projects = fixture(vertical, ['projects']);
    const projectTools = buildProjectsTools(projects.helpers);
    await projectTools.listProjects.execute!({}, call);
    expect(projects.db.project.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ client: false }),
      })
    );
    expect(
      await projectTools.createProject.execute!({ name: 'Project', clientName: 'Company' }, call)
    ).toHaveProperty('error');
    expect(projects.db.client.findMany).not.toHaveBeenCalled();
  });

  it.each(
    ALL_VERTICALS.filter((vertical) => isRestaurantVertical(vertical) || vertical === 'PHARMACY')
  )('requires explicit note shares for branch staff in %s', async (vertical) => {
    const { helpers, db } = fixture(vertical, ['notes'], 'EMPLOYEE');
    const notes = buildNotesTools(helpers);
    expect(await notes.searchNotes.execute!({}, call)).toMatchObject([
      { client: null, project: null },
    ]);
    expect(db.note.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            {
              OR: [
                { authorId: 'viewer' },
                {
                  visibility: { in: ['SHARED', 'TEAM'] },
                  shares: { some: { userId: 'viewer' } },
                },
              ],
            },
          ],
        },
      })
    );
    expect(
      await notes.updateNote.execute!({ title: 'Shared', newTitle: 'Changed' }, call)
    ).toMatchObject({ error: expect.stringContaining('permission') });
    expect(
      await notes.createNote.execute!({ title: 'Another', projectName: 'Private' }, call)
    ).toHaveProperty('error');
    expect(await notes.searchNotes.execute!({ clientName: 'Company' }, call)).toHaveProperty(
      'error'
    );
    expect(db.client.findMany).not.toHaveBeenCalled();
    expect(db.project.findMany).not.toHaveBeenCalled();
  });

  it('filters licensed links by membership and respects a denied team directory', async () => {
    const { helpers, db } = fixture('HOSPITALITY', ['notes', 'projects', 'clients'], 'EMPLOYEE');
    expect(await buildNotesTools(helpers).searchNotes.execute!({}, call)).toMatchObject([
      { client: 'Company', project: null },
    ]);
    expect(db.project.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['private-project'] }, members: { some: { userId: 'viewer' } } },
      })
    );
    await helpers.resolvePerson('unavailable');
    expect(db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'viewer' }),
      })
    );
  });

  it('limits Pharmacy audit searches to branches assigned to a non-owner administrator', async () => {
    const { helpers, db } = fixture('PHARMACY', ['audit']);
    await buildInsightsTools(helpers).searchAuditLog.execute!({ query: 'shift' }, call);
    expect(db.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [
            {
              OR: expect.arrayContaining([
                { metadata: { path: ['branchId'], equals: 'assigned' } },
              ]),
            },
          ],
          OR: expect.any(Array),
        }),
      })
    );
  });

  it.each([
    ['EMPLOYEE', ['clients', 'finance', 'notes'], ['note_created', 'note_shared']],
    ['ADMIN', ['meetings'], ['meeting_joined']],
  ] as const)(
    'filters historical activity by role and current source grants for %s',
    async (role, modules, types) => {
      const { helpers, db } = fixture('PHARMACY', [...modules], role);
      await buildInsightsTools(helpers).getRecentActivity.execute!({}, call);
      expect(db.activity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ type: { in: types } }),
        })
      );
    }
  );
});
