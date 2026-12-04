import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * DEV-1021: the dashboard's register incident tile, its approvals page and
 * `pharmacySafety.approveRegisterIncident` admit exactly the same branches. The System Owner
 * counts as fully assigned to every active branch outside a support session; everyone else, and
 * every support session, has only their active full assignment rows.
 */
const f = vi.hoisted(() => ({ ctx: null as unknown }));

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: () => true,
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: () => null,
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: vi.fn(async (_subject: unknown, action: string) => action === 'pharmacy:safety'),
}));
vi.mock('../../../pharmacy/purchasing/_lib/console', () => ({
  tenantContext: async () => f.ctx,
}));
vi.mock('@/server/routers/pharmacy-reports', () => ({
  pharmacyReportAccess: async () => 'ALL',
  pharmacyReportsRouter: {
    createCaller: () => ({
      branches: async () => ({
        branches: [
          { id: 'north', name: 'North' },
          { id: 'south', name: 'South' },
        ],
      }),
    }),
  },
}));
vi.mock('@/server/routers/pharmacy-medicine', async (load) => ({
  ...(await load<typeof import('@/server/routers/pharmacy-medicine')>()),
  catalogueAccess: async () => ({ reviewer: false, ownerFallback: false }),
}));

import type { TRPCContext } from '@/server/trpc';
import { readDashboardApprovals } from '@/server/pharmacy-dashboard-approvals';
import { pharmacySafetyRouter } from '@/server/routers/pharmacy-safety';
import ApprovalQueue from './page';

const ORG = 'org-1';
const BRANCHES = [
  { id: 'north', active: true },
  { id: 'south', active: true },
  { id: 'closed', active: false },
];
const INCIDENTS = [
  { id: 'incident-north', branchId: 'north', serial: 11 },
  { id: 'incident-south', branchId: 'south', serial: 22 },
  { id: 'incident-closed', branchId: 'closed', serial: 33 },
];

type Where = Record<string, unknown> & {
  id?: string | { gt?: string; in?: string[] };
  branchId?: string | { in: string[] };
};
const matches = (value: string, rule: unknown) =>
  rule === undefined ||
  (typeof rule === 'string'
    ? value === rule
    : (!(rule as { in?: string[] }).in || (rule as { in: string[] }).in.includes(value)) &&
      (!(rule as { gt?: string }).gt || value > (rule as { gt: string }).gt));

function fixture(actor: { owner: boolean; assigned: string[]; support?: boolean }) {
  const approvals: string[] = [];
  const isActive = (id: string) => BRANCHES.some((b) => b.id === id && b.active);
  const incidents = (where: Where) =>
    INCIDENTS.filter(
      (row) =>
        where.organizationId === ORG &&
        matches(row.id, where.id) &&
        matches(row.branchId, where.branchId) &&
        (where.status === undefined || where.status === 'OPEN')
    ).map((row) => ({
      id: row.id,
      branchId: row.branchId,
      entry: { serial: row.serial },
      expectedBalance: 10,
      actualBalance: 9,
    }));
  const db = {
    user: {
      findUnique: vi.fn(async () =>
        actor.owner
          ? {
              role: 'ADMIN',
              status: 'ACTIVE',
              organizationRole: { key: 'owner', isSystem: true, permissions: [] },
              permissionOverrides: [],
            }
          : null
      ),
    },
    pharmacyBranchAssignment: {
      findMany: vi.fn(async ({ where }: { where: { branch?: { active?: boolean } } }) =>
        actor.assigned
          .filter((id) => !where.branch?.active || isActive(id))
          .map((branchId) => ({ branchId }))
      ),
    },
    pharmacyBranch: {
      findFirst: vi.fn(
        async ({ where }: { where: { id: string; active?: boolean } }) =>
          BRANCHES.find((b) => b.id === where.id && (!where.active || b.active)) ?? null
      ),
      findMany: vi.fn(async ({ where }: { where: Where & { active?: boolean } }) =>
        BRANCHES.filter((b) => (!where.active || b.active) && matches(b.id, where.id)).map((b) => ({
          id: b.id,
        }))
      ),
    },
    pharmacyRegisterIncident: {
      count: vi.fn(async ({ where }: { where: Where }) => incidents(where).length),
      findMany: vi.fn(async ({ where }: { where: Where }) => incidents(where)),
      findFirst: vi.fn(async ({ where }: { where: Where }) => incidents(where)[0] ?? null),
    },
    pharmacyRegisterIncidentApproval: {
      create: vi.fn(async ({ data }: { data: { incidentId: string } }) => {
        approvals.push(data.incidentId);
        return { id: `approval-${data.incidentId}` };
      }),
    },
  };
  const ctx = {
    db,
    entitlements: { organizationId: ORG, modules: [] },
    session: {
      user: {
        id: 'actor-1',
        organizationId: ORG,
        role: actor.owner ? 'ADMIN' : 'EMPLOYEE',
        status: 'ACTIVE',
        ...(actor.support ? { isSupportSession: true } : {}),
      },
    },
    support: actor.support ? { supportSessionId: 'support-1', platformUserId: 'platform-1' } : null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
  f.ctx = ctx;
  return { ctx, approvals };
}

async function approvable(ctx: TRPCContext) {
  const caller = pharmacySafetyRouter.createCaller(ctx);
  const admitted: string[] = [];
  for (const incident of INCIDENTS) {
    const approved = await caller
      .approveRegisterIncident({ incidentId: incident.id, reason: 'Counted again' })
      .then(
        () => true,
        () => false
      );
    if (approved) admitted.push(incident.id);
  }
  return admitted;
}

async function listed() {
  cleanup();
  render(
    await ApprovalQueue({
      params: Promise.resolve({ queue: 'register' }),
      searchParams: Promise.resolve({}),
    })
  );
  return INCIDENTS.filter((row) =>
    screen.queryByText(new RegExp(`Register entry #${row.serial}$`))
  ).map((row) => row.id);
}

afterEach(cleanup);

describe('register incident tile, page and approval share one branch admission', () => {
  it.each([
    ['System Owner with no assignment row', { owner: true, assigned: [] }, ['north', 'south']],
    ['assigned manager', { owner: false, assigned: ['north', 'closed'] }, ['north']],
    [
      'System Owner inside a support session',
      { owner: true, assigned: ['south'], support: true },
      ['south'],
    ],
    ['support session with no assignment row', { owner: true, assigned: [], support: true }, []],
  ])('%s', async (_case, actor, branches) => {
    const expected = INCIDENTS.filter((row) => branches.includes(row.branchId)).map(
      (row) => row.id
    );
    const { ctx } = fixture(actor);
    const tile = (await readDashboardApprovals(ctx, ['north', 'south'])).find(
      (row) => row.label === 'Register incident approvals'
    );
    expect(tile?.value ?? 0).toBe(expected.length);
    if (expected.length) {
      expect(await listed()).toEqual(expected);
    } else {
      await expect(
        ApprovalQueue({
          params: Promise.resolve({ queue: 'register' }),
          searchParams: Promise.resolve({}),
        })
      ).rejects.toThrow('NEXT_NOT_FOUND');
    }
    const { ctx: approver, approvals } = fixture(actor);
    expect(await approvable(approver)).toEqual(expected);
    expect(approvals).toEqual(expected);
  });
});
