// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { can } from '@/lib/abac';
import { router, type TRPCContext } from '../trpc';
import { chatRouter } from './chat';
import { clientsRouter } from './clients';
import { dashboardRouter } from './dashboard';
import { meetingsRouter } from './meetings';
import { notesRouter } from './notes';
import { projectsRouter } from './projects';
import { reviewsRouter } from './reviews';
import { teamStatsRouter } from './team-stats';

vi.mock('server-only', () => ({}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/abac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/abac')>()),
  can: vi.fn(),
}));

// Use the public paths so these tests also exercise the procedure licence gate.
const procedures = router({
  chat: chatRouter,
  clients: clientsRouter,
  dashboard: dashboardRouter,
  meetings: meetingsRouter,
  notes: notesRouter,
  projects: projectsRouter,
  reviews: reviewsRouter,
  teamStats: teamStatsRouter,
});

function caller(
  enabledModules: string[],
  db: object = {},
  vertical = 'AGENCY',
  organizationId = 'org'
) {
  return procedures.createCaller({
    db,
    entitlements: { organizationId, enabledModules, modules: [], vertical },
    organization: { id: organizationId, vertical },
    session: {
      expires: 'later',
      user: { id: 'me', role: 'ADMIN', status: 'ACTIVE', organizationId },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

beforeEach(() => {
  vi.mocked(can).mockResolvedValue(true);
});

describe('independent module access', () => {
  it.each(['chat', 'meetings', 'notes', 'projects', 'reviews'] as const)(
    '%s can select active workspace members without an HR licence',
    async (key) => {
      const findMany = vi.fn().mockResolvedValue([]);
      const db = { user: { findMany } };
      await caller([key], db)[key].memberOptions();
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: 'org',
            status: { in: ['ACTIVE', 'ON_LEAVE'] },
          }),
          select: { id: true, name: true, avatar: true, title: true },
        })
      );
      await expect(caller(['hr'], db)[key].memberOptions()).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(findMany).toHaveBeenCalledOnce();
    }
  );
  it('limits a picker to the caller when directory access is refused', async () => {
    vi.mocked(can).mockResolvedValue(false);
    const findMany = vi.fn().mockResolvedValue([]);
    const api = caller(['chat', 'reviews'], { user: { findMany } });
    await api.chat.memberOptions();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'me' }) })
    );
    await expect(api.reviews.memberOptions()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(findMany).toHaveBeenCalledOnce();
  });
  it('keeps property scope on the Reviews picker and refuses unregistered verticals', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const db = { user: { findMany } };
    await caller(['reviews'], db, 'HOSPITALITY').reviews.memberOptions();
    expect(
      findMany.mock.calls[0][0].where.AND[0].hotelPropertyAssignments.some.property.assignments.some
    ).toMatchObject({ userId: 'me', active: true });
    await expect(caller(['reviews'], db, 'unknown').reviews.memberOptions()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(findMany).toHaveBeenCalledOnce();
  });
  it('does not query other modules from the baseline dashboard', async () => {
    const { dashboard } = caller(['dashboard']);
    expect(await dashboard.getStats()).toMatchObject({
      activeProjects: 0,
      pendingLeaves: 0,
      revenue: [],
      expenses: [],
    });
    expect(await dashboard.getRecentActivity()).toEqual([]);
    expect(await dashboard.getMyTasks()).toEqual([]);
    expect(await dashboard.getProjectCards()).toEqual([]);
    expect(await dashboard.getUpcomingDeadlines()).toEqual([]);
    await expect(dashboard.getRevenueChart()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('filters the activity feed before fetching denormalized event descriptions', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    await caller(['dashboard', 'meetings'], {
      activity: { findMany },
    }).dashboard.getRecentActivity();
    expect(findMany.mock.calls[0][0].where).toEqual({ type: { in: ['meeting_joined'] } });
  });
  it('HR alone never labels members idle based on unavailable project work', async () => {
    const findMany = vi
      .fn()
      .mockResolvedValue([{ id: 'me', name: 'Member', lastActiveAt: new Date() }]);
    const data = await caller(['hr'], { user: { findMany } }).teamStats.getAll();
    expect(data.members).toHaveLength(1);
    expect(data.alerts).toEqual([]);
  });
  it('keeps Clients usable without Projects or Finance and denies invoice creation', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'one', _count: { documents: 1 } }]);
    const { clients } = caller(['clients'], { client: { findMany } });
    expect(await clients.getAll()).toEqual([
      { id: 'one', _count: { documents: 1, projects: 0, invoices: 0 }, totalRevenue: [] },
    ]);
    expect(findMany.mock.calls[0][0].include._count.select).toEqual({
      documents: true,
      projects: false,
      invoices: false,
    });
    await expect(
      clients.generateInvoiceFromContract({ contractId: 'private' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('hides old client links and refuses new ones with only Projects', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'one', clientId: 'private' }]);
    const { projects } = caller(['projects'], { project: { findMany } });
    expect(await projects.getAll()).toEqual([{ id: 'one', clientId: null, client: null }]);
    expect(findMany.mock.calls[0][0].include.client).toBe(false);
    await expect(
      projects.create({ name: 'Example', type: 'CLIENT', clientId: 'private' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('prevents using Notes filters to probe disabled integrations', async () => {
    const { notes } = caller(['notes']);
    await expect(notes.list({ projectId: 'private' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(notes.list({ clientId: 'private' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

const runtime = process.env.TEST_DATABASE_URL;
it.runIf(runtime && runtime === process.env.DATABASE_URL)(
  'preserves historical links across grant changes without returning unavailable data (PostgreSQL)',
  async () => {
    const organizationId = 'shared_links_' + randomUUID();
    await withTenantDb(organizationId, async (db) => {
      await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Links',
          displayName: 'Links',
        },
      });
      const client = await db.client.create({ data: { name: 'Fixture client' } });
      const project = await db.project.create({
        data: { name: 'Fixture project', type: 'CLIENT', clientId: client.id },
      });
      const contract = await db.contract.create({
        data: { title: 'Fixture contract', clientId: client.id, projectId: project.id },
      });
      const invoice = await db.invoice.create({
        data: {
          invoiceNumber: 'TEST',
          clientId: client.id,
          projectId: project.id,
          items: [],
          subtotal: 10,
          total: 10,
          dueDate: new Date(),
        },
      });
      const api = (...modules: string[]) => caller(modules, db, 'AGENCY', organizationId);
      const clientsOnly = api('clients').clients;
      expect(await clientsOnly.getAll()).toMatchObject([{ _count: { projects: 0, invoices: 0 } }]);
      expect(await clientsOnly.getById({ id: client.id })).toMatchObject({
        projects: [],
        invoices: [],
        contracts: [{ id: contract.id, projectId: null, project: null }],
      });
      expect(await api('clients', 'finance').clients.getById({ id: client.id })).toMatchObject({
        projects: [],
        invoices: [{ id: invoice.id, projectId: null, project: null }],
      });
      expect(await api('projects').projects.getAll()).toMatchObject([
        { id: project.id, clientId: null, client: null },
      ]);
      expect(
        await api('clients', 'finance', 'projects').clients.getById({ id: client.id })
      ).toMatchObject({
        projects: [{ id: project.id }],
        invoices: [{ id: invoice.id, projectId: project.id }],
        contracts: [{ id: contract.id, projectId: project.id }],
      });
      await db.invoice.delete({ where: { id: invoice.id } });
      await db.project.delete({ where: { id: project.id } });
      await db.client.delete({ where: { id: client.id } });
      await db.organization.delete({ where: { id: organizationId } });
    });
  }
);
