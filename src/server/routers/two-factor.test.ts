import { hashRecoveryCode } from '@/lib/totp';
import { hashSync } from 'bcryptjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRateLimit, rateLimit } from '@/lib/rate-limit';
import { router, type TRPCContext } from '../trpc';
import { twoFactorRouter } from './two-factor';

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));

const app = router({ twoFactor: twoFactorRouter });
const password = 'synthetic account password';
const account = {
  id: 'member_one',
  organizationId: 'org_test',
  email: 'member-one@example.invalid',
  name: 'Test member',
  password: hashSync(password, 4),
  status: 'ACTIVE',
  // Public RFC 6238 test vector, with the clock fixed at 59 seconds.
  twoFactorSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  twoFactorEnabledAt: null as Date | null,
};
const secondAccount = {
  ...account,
  id: 'member_two',
  email: 'member-two@example.invalid',
  password: hashSync('second synthetic password', 4),
};
const credentials = { password, token: '287082' };
const ip = '192.0.2.35';
const accountKey = `login:acct:${account.organizationId}:${account.email}`;
const ipKey = `login:ip:${ip}`;

function setup(
  enabled = false,
  actorId = account.id,
  support = false,
  storedPassword: string | null = account.password
) {
  const user = {
    ...account,
    password: storedPassword,
    twoFactorEnabledAt: enabled ? new Date() : null,
  };
  const users = [user, { ...secondAccount, twoFactorEnabledAt: user.twoFactorEnabledAt }];
  const lookup = vi.fn(
    async ({ where }: { where: { id: string } }) =>
      users.find((member) => member.id === where.id) ?? null
  );
  const db = {
    user: {
      findUnique: lookup,
      update: vi.fn(async () => user),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    outboundEffect: { create: vi.fn(async () => ({})) },
    auditLog: { create: vi.fn(async () => ({})) },
    twoFactorRecoveryCode: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
      findFirst: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    $transaction: vi.fn(async (run) => (typeof run === 'function' ? run(db) : Promise.all(run))),
  };
  const caller = app.createCaller({
    db,
    organization: { id: account.organizationId, isDemo: false },
    entitlements: { enabledModules: [], modules: [] },
    session: {
      expires: 'later',
      user: {
        id: actorId,
        organizationId: account.organizationId,
        status: 'ACTIVE',
        role: 'EMPLOYEE',
        isSupportSession: support,
      },
    },
    audit: { detail: {}, db },
    requestMeta: { ip, userAgent: null },
    support: null,
  } as unknown as TRPCContext).twoFactor;
  return { caller, db };
}

beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(59_000);
  await clearRateLimit(accountKey);
  await clearRateLimit(`login:acct:${secondAccount.organizationId}:${secondAccount.email}`);
  await clearRateLimit(ipKey);
});
afterEach(() => vi.restoreAllMocks());

describe('sign-in two-factor changes', () => {
  it.each(['beginEnrollment', 'confirmEnrollment', 'disable'] as const)(
    '%s refuses a wrong password, charges the login budget and makes no change',
    async (operation) => {
      const { caller, db } = setup(operation === 'disable');
      const input =
        operation === 'beginEnrollment'
          ? { password: 'synthetic-wrong' }
          : { ...credentials, password: 'synthetic-wrong' };
      await expect(caller[operation](input as typeof credentials)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect((await rateLimit(accountKey, 10, 300_000)).remaining).toBe(8);
      expect((await rateLimit(ipKey, 30, 300_000)).remaining).toBe(28);
      expect(db.user.updateMany).not.toHaveBeenCalled();
      expect(db.user.update).not.toHaveBeenCalled();
      expect(db.outboundEffect.create).not.toHaveBeenCalled();
      expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toContain('synthetic-wrong');
    }
  );

  it.each(['beginEnrollment', 'confirmEnrollment', 'disable'] as const)(
    '%s refuses missing passwords, support sessions and attempts to target another account',
    async (operation) => {
      const input = operation === 'beginEnrollment' ? { password } : credentials;
      const normal = setup(operation === 'disable');
      await expect(
        normal.caller[operation]({ token: credentials.token } as typeof credentials)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      const support = setup(operation === 'disable', account.id, true);
      await expect(support.caller[operation](input as typeof credentials)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(support.db.user.findUnique).not.toHaveBeenCalled();
      const other = setup(operation === 'disable', 'member_two');
      const targeted = { ...credentials, userId: account.id };
      await expect(other.caller[operation](targeted)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      await expect(other.caller[operation](input as typeof credentials)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(other.db.user.updateMany).not.toHaveBeenCalled();
    }
  );

  it('refuses even correct credentials after ten failed code checks in the account window', async () => {
    const { caller, db } = setup(true);
    for (let i = 0; i < 10; i++) {
      await expect(caller.disable({ password, token: '287083' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    await expect(caller.disable(credentials)).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.outboundEffect.create).not.toHaveBeenCalled();
  });

  it('starts enrollment only for the verified account and refunds just the successful attempt', async () => {
    const { caller, db } = setup();
    await rateLimit(accountKey, 10, 300_000);
    const { secret } = await caller.beginEnrollment({ password });
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: account.id, twoFactorEnabledAt: null }),
      data: { twoFactorSecret: secret },
    });
    expect((await rateLimit(accountKey, 10, 300_000)).remaining).toBe(8);
    expect(db.outboundEffect.create).not.toHaveBeenCalled();
    expect(db.twoFactorRecoveryCode.createMany).not.toHaveBeenCalled();
  });

  it('requires a current authenticator code to confirm enrollment', async () => {
    const { caller, db } = setup();
    await expect(caller.confirmEnrollment({ password, token: '287083' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.outboundEffect.create).not.toHaveBeenCalled();
  });

  it('cannot overwrite a changed enrollment or issue codes or email on a stale write', async () => {
    const { caller, db } = setup();
    db.user.updateMany.mockResolvedValue({ count: 0 });
    await expect(caller.confirmEnrollment(credentials)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: account.id,
        organizationId: account.organizationId,
        status: 'ACTIVE',
        email: account.email,
        password: account.password,
        twoFactorSecret: account.twoFactorSecret,
        twoFactorEnabledAt: null,
      },
      data: { twoFactorEnabledAt: expect.any(Date) },
    });
    expect(db.twoFactorRecoveryCode.deleteMany).not.toHaveBeenCalled();
    expect(db.twoFactorRecoveryCode.createMany).not.toHaveBeenCalled();
    expect(db.outboundEffect.create).not.toHaveBeenCalled();
  });

  it('withholds database error details from the public error and audit', async () => {
    const { caller, db } = setup();
    db.user.updateMany.mockRejectedValueOnce(new Error('synthetic database detail'));
    await expect(caller.beginEnrollment({ password })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Could not change two-factor authentication.',
    });
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toContain(
      'synthetic database detail'
    );
  });

  it('disables with an unused recovery code once and audits only its kind', async () => {
    const { caller, db } = setup(true);
    const token = 'abcde-f0123';
    db.twoFactorRecoveryCode.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(caller.disable({ password, token })).resolves.toEqual({ success: true });
    expect(db.twoFactorRecoveryCode.updateMany).toHaveBeenCalledWith({
      where: { userId: account.id, codeHash: hashRecoveryCode(token), usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: { twoFactor: 'disabled', factorKind: 'recovery' },
        input: '[skipped]',
      }),
    });
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toContain(token);
    await expect(caller.disable({ password, token })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(db.user.updateMany).toHaveBeenCalledTimes(1);
  });

  it('directs passwordless members to their sign-on provider without spending either budget', async () => {
    const { caller, db } = setup(true, account.id, false, null);
    await expect(caller.disable(credentials)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Two-step verification for your account is managed by your sign-on provider.',
    });
    expect((await rateLimit(accountKey, 10, 300_000)).remaining).toBe(9);
    expect((await rateLimit(ipKey, 30, 300_000)).remaining).toBe(29);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it.each(['ABCDEF0123', 'abcde f0123', ' ABCDE-F0123 '])(
    'disable matches a recovery code typed as %j to the stored hash',
    async (token) => {
      const { caller, db } = setup(true);
      db.twoFactorRecoveryCode.updateMany.mockResolvedValueOnce({ count: 1 });
      await expect(caller.disable({ password, token })).resolves.toEqual({ success: true });
      expect(db.twoFactorRecoveryCode.updateMany).toHaveBeenCalledWith({
        where: { userId: account.id, codeHash: hashRecoveryCode('abcde-f0123'), usedAt: null },
        data: { usedAt: expect.any(Date) },
      });
    }
  );

  it('charges a wrong recovery code typed without its dash to the same two budgets', async () => {
    const { caller } = setup(true);
    await expect(caller.disable({ password, token: 'ABCDEFFFFF' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect((await rateLimit(accountKey, 10, 300_000)).remaining).toBe(8);
    expect((await rateLimit(ipKey, 30, 300_000)).remaining).toBe(28);
  });

  it('charges an incorrect recovery code to both sign-in budgets', async () => {
    const { caller, db } = setup(true);
    await expect(caller.disable({ password, token: 'abcde-fffff' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect((await rateLimit(accountKey, 10, 300_000)).remaining).toBe(8);
    expect((await rateLimit(ipKey, 30, 300_000)).remaining).toBe(28);
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.twoFactorRecoveryCode.deleteMany).not.toHaveBeenCalled();
  });

  it.each(['confirmEnrollment', 'disable'] as const)(
    '%s audits the change and queues one email for the account',
    async (operation) => {
      const { caller, db } = setup(operation === 'disable');
      const result = await caller[operation](credentials);
      const state = operation === 'disable' ? 'disabled' : 'enabled';
      expect(db.outboundEffect.create).toHaveBeenCalledExactlyOnceWith({
        select: { id: true },
        data: expect.objectContaining({
          kind: 'email',
          payload: expect.objectContaining({
            to: { email: account.email, name: account.name },
            subject: expect.stringContaining(state),
          }),
        }),
      });
      expect(db.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: `twoFactor.${operation}`,
          targetId: account.id,
          outcome: 'SUCCESS',
          input: '[skipped]',
          metadata:
            operation === 'disable'
              ? { twoFactor: state, factorKind: 'authenticator' }
              : { twoFactor: state },
        }),
      });
      const evidence = JSON.stringify([
        db.outboundEffect.create.mock.calls,
        db.auditLog.create.mock.calls,
      ]);
      for (const secret of [
        password,
        credentials.token,
        account.twoFactorSecret,
        ...('recoveryCodes' in result ? result.recoveryCodes : []),
      ]) {
        expect(evidence).not.toContain(secret);
      }
    }
  );
});
