import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/approval-authenticator-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/approval-authenticator-gate')>()),
  holdsAnyApprovalRight: vi.fn().mockResolvedValue(true),
}));
const db = vi.hoisted(() => ({
  $queryRaw: vi.fn().mockResolvedValue([]),
  restaurantOperatorCredential: { findFirst: vi.fn(), update: vi.fn() },
  auditLog: { create: vi.fn() },
  // The approval check reads the owner's authenticator policy: fixed PINs are allowed
  // and this manager has enrolled no authenticator, so the PIN itself is verified.
  organization: { findFirst: vi.fn().mockResolvedValue({ requireApprovalAuthenticator: false }) },
  approvalAuthenticator: { findFirst: vi.fn().mockResolvedValue(null) },
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: vi.fn(async (_org: string, run: (tx: unknown) => unknown) => run(db)),
}));
import { NO_PIN_SET_MESSAGE } from '@/lib/pharmacy/own-pin-policy';
import { hashOperatorCredential } from '@/lib/restaurant/operator-credentials';
import { authenticateDayReopenPin, DAY_REOPEN_PIN_BLOCKED } from './day-reopen-authorization';

const input = { organizationId: 'tenant-a', actorId: 'manager-a', pin: '4321' };
let credentialHash: string;
beforeAll(async () => {
  credentialHash = await hashOperatorCredential('PIN', input.pin);
});
beforeEach(() => {
  vi.clearAllMocks();
  db.organization.findFirst.mockResolvedValue({ requireApprovalAuthenticator: false });
  db.approvalAuthenticator.findFirst.mockResolvedValue(null);
  db.restaurantOperatorCredential.findFirst.mockResolvedValue({
    id: 'credential-a',
    credentialHash,
    failedAttempts: 0,
    lockedUntil: null,
  });
});

describe('fresh day-reopen credentials', () => {
  it('authenticates only the current active actor in the current tenant on every attempt', async () => {
    await expect(authenticateDayReopenPin(input)).resolves.toEqual({ verified: true });
    await expect(authenticateDayReopenPin(input)).resolves.toEqual({ verified: true });
    expect(db.restaurantOperatorCredential.findFirst).toHaveBeenCalledTimes(2);
    expect(db.restaurantOperatorCredential.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'tenant-a',
        type: 'PIN',
        revokedAt: null,
        deviceId: null,
        staffProfile: {
          organizationId: 'tenant-a',
          userId: 'manager-a',
          status: 'ACTIVE',
          user: { organizationId: 'tenant-a', status: 'ACTIVE' },
        },
      },
      orderBy: { id: 'asc' },
    });
    // DEV-961: each accepted approval writes the uniform approval row (method PIN), and
    // nothing else: no FAILURE row.
    expect(db.auditLog.create).toHaveBeenCalledTimes(2);
    for (const [call] of db.auditLog.create.mock.calls)
      expect(call).toEqual({
        data: expect.objectContaining({
          organizationId: 'tenant-a',
          actorId: 'manager-a',
          outcome: 'SUCCESS',
          metadata: expect.objectContaining({ approvalMethod: 'PIN' }),
        }),
      });
  });

  it('persists a wrong-PIN strike and failure audit without storing the credential', async () => {
    await expect(authenticateDayReopenPin({ ...input, pin: '0000' })).resolves.toEqual({
      blocked: DAY_REOPEN_PIN_BLOCKED,
    });
    expect(db.restaurantOperatorCredential.update).toHaveBeenCalledWith({
      where: { id: 'credential-a' },
      data: expect.objectContaining({ failedAttempts: 1 }),
    });
    // Wording must not depend on another lookup after the strike is written.
    expect(db.organization.findFirst.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      db.restaurantOperatorCredential.update.mock.invocationCallOrder[0]!
    );
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'tenant-a',
        actorId: 'manager-a',
        outcome: 'FAILURE',
        errorCode: 'DAY_REOPEN_PIN_REFUSED',
      }),
    });
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toMatch(/4321|0000|credentialHash/);
  });

  it('names the authenticator code, not the PIN, on refusal in code mode', async () => {
    db.organization.findFirst.mockResolvedValue({ requireApprovalAuthenticator: true });
    db.approvalAuthenticator.findFirst.mockResolvedValue({
      id: 'authenticator-a',
      encryptedSecret: 'not a usable secret',
    });
    await expect(authenticateDayReopenPin({ ...input, pin: '000000' })).resolves.toEqual({
      blocked: 'Day not reopened. Enter your owner or manager authenticator code.',
    });
    expect(db.restaurantOperatorCredential.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'credential-a' },
      data: expect.objectContaining({ failedAttempts: 1 }),
    });
  });

  it.each([true, false])(
    'explains the first missing prerequisite without counting a strike (staff PIN exists: %s)',
    async (hasCredential) => {
      db.organization.findFirst.mockResolvedValue({ requireApprovalAuthenticator: true });
      if (!hasCredential) db.restaurantOperatorCredential.findFirst.mockResolvedValue(null);
      await expect(authenticateDayReopenPin({ ...input, pin: '000000' })).resolves.toEqual({
        blocked: hasCredential ? 'Set up your approval code first' : NO_PIN_SET_MESSAGE,
      });
      expect(db.restaurantOperatorCredential.update).not.toHaveBeenCalled();
      expect(db.auditLog.create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({ outcome: 'FAILURE', errorCode: 'DAY_REOPEN_PIN_REFUSED' }),
      });
    }
  );

  it('shows the retry time on the locking strike without publishing remaining attempts', async () => {
    const now = new Date('2026-11-30T23:55:00Z');
    db.restaurantOperatorCredential.findFirst.mockResolvedValue({
      id: 'credential-a',
      credentialHash,
      failedAttempts: 4,
      lockedUntil: null,
    });
    await expect(authenticateDayReopenPin({ ...input, pin: '0000' }, now)).resolves.toEqual({
      blocked: 'Day not reopened. Approval is locked. Try again in 15 minutes.',
    });
    expect(db.restaurantOperatorCredential.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'credential-a' },
      data: { failedAttempts: 0, lockedUntil: new Date('2026-12-01T00:10:00Z') },
    });
  });

  it.each([
    ['en-PK', 'Day not reopened. Approval is locked. Try again in 12 minutes.'],
    ['ur-PK', 'کاروباری دن دوبارہ نہیں کھولا گیا۔ منظوری مقفل ہے۔ 12 منٹ میں دوبارہ کوشش کریں۔'],
    ['not a locale', 'Day not reopened. Approval is locked. Try again in 12 minutes.'],
  ])('rounds up and uses the workspace language for %s', async (locale, blocked) => {
    db.organization.findFirst.mockResolvedValue({ requireApprovalAuthenticator: false, locale });
    const now = new Date('2026-11-30T23:55:00Z');
    db.restaurantOperatorCredential.findFirst.mockResolvedValue({
      id: 'credential-a',
      credentialHash,
      failedAttempts: 0,
      lockedUntil: new Date(now.getTime() + 11 * 60_000 + 1),
    });
    await expect(authenticateDayReopenPin(input, now)).resolves.toEqual({ blocked });
    expect(db.restaurantOperatorCredential.update).not.toHaveBeenCalled();
    expect(db.auditLog.create).toHaveBeenCalledOnce();
  });

  it.each(['missing', 'locked'])(
    'refuses a %s self credential even with the correct PIN',
    async (state) => {
      const now = new Date('2026-11-30T10:00:00Z');
      db.restaurantOperatorCredential.findFirst.mockResolvedValue(
        state === 'missing'
          ? null
          : {
              id: 'credential-a',
              credentialHash,
              failedAttempts: 5,
              lockedUntil: new Date('2026-11-30T10:01:00Z'),
            }
      );
      await expect(authenticateDayReopenPin(input, now)).resolves.toEqual({
        blocked:
          state === 'missing'
            ? NO_PIN_SET_MESSAGE
            : 'Day not reopened. Approval is locked. Try again in 1 minute.',
      });
      expect(db.restaurantOperatorCredential.update).not.toHaveBeenCalled();
      expect(db.auditLog.create).toHaveBeenCalledOnce();
    }
  );
});
