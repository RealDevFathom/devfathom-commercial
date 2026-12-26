import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn(() => ({})) }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(async () => ({ enabledModules: [] })),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

import { dashboardRouter } from './dashboard';

function caller(role: 'ADMIN' | 'MEMBER') {
  const findMany = vi.fn(async () => []);
  const api = dashboardRouter.createCaller({
    db: { task: { findMany }, milestone: { findMany } },
    organization: { timezone: 'America/Los_Angeles' },
    session: { user: { id: 'viewer', role, status: 'ACTIVE' } },
    entitlements: { enabledModules: [] },
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);

  return { api, findMany };
}

describe('dashboard.getMyTasks', () => {
  it('only returns tasks in projects accessible to a non-admin assignee', async () => {
    const { api, findMany } = caller('MEMBER');

    await api.getMyTasks();

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          assignees: { some: { userId: 'viewer' } },
          column: {
            name: { not: 'Done' },
            board: { project: { members: { some: { userId: 'viewer' } } } },
          },
        },
      })
    );
  });

  it('keeps the administrator all-project capability', async () => {
    const { api, findMany } = caller('ADMIN');

    await api.getMyTasks();

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          assignees: { some: { userId: 'viewer' } },
          column: { name: { not: 'Done' } },
        },
      })
    );
  });
});

it('keeps today’s milestones until the workspace reaches the next calendar day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { api, findMany } = caller('MEMBER');
    vi.setSystemTime(new Date('2027-01-29T07:59:59Z'));
    await api.getUpcomingDeadlines();
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          completedAt: null,
          dueDate: { gte: new Date('2027-01-28') },
          project: { members: { some: { userId: 'viewer' } } },
        },
      })
    );
    vi.setSystemTime(new Date('2027-01-29T08:00:00Z'));
    await api.getUpcomingDeadlines();
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ dueDate: { gte: new Date('2027-01-29') } }),
      })
    );
  } finally {
    vi.useRealTimers();
  }
});
