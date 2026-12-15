import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRateLimit, rateLimit, rateLimitHasCapacity } from '@/lib/rate-limit';
import { router, type TRPCContext } from '../trpc';
import { teamRouter } from './team';

const bcrypt = vi.hoisted(() => ({ compare: vi.fn(), hash: vi.fn() }));
vi.mock('bcryptjs', () => bcrypt);
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/email', () => ({ appUrl: vi.fn(), sendEmail: vi.fn(), templates: {} }));
vi.mock('@/lib/notifications', () => ({ notify: vi.fn() }));

const app = router({ team: teamRouter });
const member = { id: 'member_one', organizationId: 'org_one', email: 'current@example.invalid' };
const input = { currentPassword: 'synthetic-current', newPassword: 'Synthetic-new-1' };
const ip = '192.0.2.74';
const windowMs = 5 * 60_000;
const budgets = [
  { key: `password-change:user:${member.id}`, limit: 10 },
  { key: `login:ip:${ip}`, limit: 30 },
  { key: `login:acct:${member.organizationId}:${member.email}`, limit: 10 },
];

function setup(status = 'ACTIVE') {
  const db = {
    user: {
      findUnique: vi.fn(async () => ({ ...member, password: 'stored-hash' })),
      update: vi.fn(),
    },
    auditLog: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data) },
  };
  const caller = app.createCaller({
    db,
    organization: { id: member.organizationId, isDemo: false },
    entitlements: { enabledModules: [], modules: [] },
    session: {
      expires: 'later',
      user: {
        ...member,
        email: 'stale@example.invalid',
        role: 'EMPLOYEE',
        status,
        mustChangePassword: true,
      },
    },
    audit: { detail: {}, db },
    requestMeta: { ip, userAgent: null },
    support: null,
  } as unknown as TRPCContext).team;
  function expectAudit(fields: Record<string, unknown>) {
    expect(db.auditLog.create).toHaveBeenCalledOnce();
    const row = db.auditLog.create.mock.calls[0][0].data;
    expect(row).toMatchObject({
      action: 'team.changePassword',
      category: 'AUTH',
      input: '[skipped]',
      actorId: member.id,
      ...fields,
    });
    for (const secret of [...Object.values(input), 'stored-hash', 'replacement-hash'])
      expect(JSON.stringify(row)).not.toContain(secret);
  }
  return { caller, db, expectAudit };
}

beforeEach(async () => {
  vi.resetAllMocks();
  bcrypt.compare.mockResolvedValue(true);
  bcrypt.hash.mockResolvedValue('replacement-hash');
  for (const { key } of budgets) await clearRateLimit(key);
});

describe('team.changePassword', () => {
  it('charges a wrong password against the member, address and current tenant account', async () => {
    bcrypt.compare.mockResolvedValue(false);
    const { caller, db, expectAudit } = setup();
    await expect(caller.changePassword(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Current password is incorrect',
    });
    expect(bcrypt.compare).toHaveBeenCalledWith(input.currentPassword, 'stored-hash');
    expect(db.user.update).not.toHaveBeenCalled();
    for (const { key } of budgets) expect(await rateLimitHasCapacity(key, 1)).toBe(false);
    expectAudit({
      targetType: 'User',
      targetId: member.id,
      outcome: 'FAILURE',
      errorCode: 'BAD_REQUEST',
    });
  });

  it.each(budgets)(
    'honors an exhausted $key before checking the password',
    async ({ key, limit }) => {
      for (let i = 0; i < limit; i++) await rateLimit(key, limit, windowMs);
      const { caller, db, expectAudit } = setup();
      await expect(caller.changePassword(input)).rejects.toMatchObject({
        code: 'TOO_MANY_REQUESTS',
      });
      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect(db.user.update).not.toHaveBeenCalled();
      for (const budget of budgets)
        expect(await rateLimitHasCapacity(budget.key, 1)).toBe(budget.key !== key);
      expectAudit({ targetId: member.id, outcome: 'FAILURE', errorCode: 'TOO_MANY_REQUESTS' });
    }
  );

  it('revokes existing sessions and refunds only this successful change', async () => {
    for (const { key, limit } of budgets) await rateLimit(key, limit, windowMs);
    const { caller, db, expectAudit } = setup();
    await expect(caller.changePassword(input)).resolves.toEqual({ success: true });
    expect(bcrypt.hash).toHaveBeenCalledWith(input.newPassword, 12);
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: member.id },
      data: {
        password: 'replacement-hash',
        passwordChangedAt: expect.any(Date),
        mustChangePassword: false,
        tokenVersion: { increment: 1 },
      },
    });
    for (const { key, limit } of budgets)
      expect((await rateLimit(key, limit, windowMs)).remaining).toBe(limit - 2);
    expectAudit({
      targetType: 'User',
      targetId: member.id,
      outcome: 'SUCCESS',
      description: 'Password changed successfully',
    });
  });

  it('omits input when the session is refused before the resolver', async () => {
    const { caller, db, expectAudit } = setup('INACTIVE');
    await expect(caller.changePassword(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expectAudit({ outcome: 'FAILURE', errorCode: 'FORBIDDEN' });
  });

  it('omits input when the replacement violates password policy', async () => {
    const { caller, db, expectAudit } = setup();
    await expect(caller.changePassword({ ...input, newPassword: 'short' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expectAudit({ outcome: 'FAILURE', errorCode: 'BAD_REQUEST' });
  });

  it('keeps driver arguments out of the audit and public response on failure', async () => {
    const { caller, db, expectAudit } = setup();
    db.user.update.mockRejectedValue(new Error('failed query arguments: replacement-hash'));
    await expect(caller.changePassword(input)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Could not change password.',
    });
    expectAudit({ outcome: 'FAILURE', errorCode: 'INTERNAL_SERVER_ERROR' });
  });
});
