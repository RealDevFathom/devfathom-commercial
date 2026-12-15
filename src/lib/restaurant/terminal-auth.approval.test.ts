import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/approval-authenticator', { spy: true });
vi.mock('@/lib/restaurant/operator-credentials', { spy: true });

import { authenticateOperator } from './terminal-auth';
import { verifyApprovalSecret } from '@/lib/approval-authenticator';
import { ApprovalPinChangeRequired } from '@/lib/pharmacy/approval-pin-change-required';
import {
  hashOperatorCredential,
  verifyOperatorCredential,
} from '@/lib/restaurant/operator-credentials';
import {
  applyOperatorAttemptCharge,
  isOperatorAttemptCharge,
} from '@/lib/test-support/operator-attempt-charge';

/**
 * DEV-879: a restaurant manager's co-authorization (voids, comps, refunds, device and camera
 * changes) is an approval, so an enrolled manager enters their authenticator code instead of
 * a PIN. Operator sign-in (unlock / switch) is not an approval and keeps the PIN.
 */

const now = new Date('2026-11-17T10:00:00.000Z');

function fakeDb({ approvalPinMustChange = false, credentialHash = 'hash' } = {}) {
  // The durable credential row: the attempt charge and the clear both move it.
  const credential = {
    id: 'cred',
    organizationId: 'org',
    deviceId: null,
    credentialHash,
    approvalPinMustChange,
    failedAttempts: 0,
    lockedUntil: null as Date | null,
    revokedAt: null,
  };
  return {
    organization: { findFirst: vi.fn().mockResolvedValue({ requireApprovalAuthenticator: false }) },
    auditLog: { create: vi.fn() },
    credential,
    $queryRaw: vi.fn(async (query: TemplateStringsArray, ...values: unknown[]) =>
      isOperatorAttemptCharge(query) ? applyOperatorAttemptCharge(() => credential, values) : []
    ),
    restaurantStaffProfile: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'staff-manager',
        primaryBranchId: 'branch',
        status: 'ACTIVE',
        userId: 'manager',
      }),
    },
    restaurantBranch: { findUnique: vi.fn() },
    restaurantOperatorCredential: {
      findMany: vi.fn(async () => [{ ...credential }]),
      findUnique: vi.fn(async () => ({ ...credential })),
      update: vi.fn(async ({ data }: { data: Partial<typeof credential> }) =>
        Object.assign(credential, data)
      ),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('authenticateOperator approvals (DEV-879)', () => {
  it('checks an approving PIN entry through the approval authenticator rule', async () => {
    const db = fakeDb();
    vi.mocked(verifyApprovalSecret).mockResolvedValueOnce('AUTHENTICATOR');
    await expect(
      authenticateOperator(db as never, {
        staffProfileId: 'staff-manager',
        type: 'PIN',
        secret: '123456',
        now,
        approval: {
          action: 'restaurant.terminal.coAuthorize',
          approverRight: 'coauth:approve',
          requestedByStaffProfileId: 'staff-cashier',
        },
      })
    ).resolves.toEqual({ ok: true, credentialId: 'cred', staffProfileId: 'staff-manager' });
    expect(verifyApprovalSecret).toHaveBeenCalledWith(db, {
      organizationId: 'org',
      approverUserId: 'manager',
      credentialHash: 'hash',
      credentialType: 'PIN',
      deviceBound: false,
      approvalPinMustChange: false,
      secret: '123456',
      action: 'restaurant.terminal.coAuthorize',
      approverRight: 'coauth:approve',
      requestedByStaffProfileId: 'staff-cashier',
      now,
    });
    expect(verifyOperatorCredential).not.toHaveBeenCalled();
  });

  it('refuses a matching approval PIN that the member must change', async () => {
    const pin = '579164';
    const db = fakeDb({
      approvalPinMustChange: true,
      credentialHash: await hashOperatorCredential('PIN', pin),
    });

    await expect(
      authenticateOperator(db as never, {
        staffProfileId: 'staff-manager',
        type: 'PIN',
        secret: pin,
        now,
        approval: { action: 'restaurant.terminal.coAuthorize', approverRight: 'coauth:approve' },
      })
    ).rejects.toBeInstanceOf(ApprovalPinChangeRequired);
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(db.restaurantOperatorCredential.update).not.toHaveBeenCalled();
  });

  it('strikes the durable lockout counter when the approval code is refused', async () => {
    const db = fakeDb();
    vi.mocked(verifyApprovalSecret).mockResolvedValueOnce(null);
    await expect(
      authenticateOperator(db as never, {
        staffProfileId: 'staff-manager',
        type: 'PIN',
        secret: '123456',
        now,
        approval: { action: 'restaurant.terminal.orderApproval', approverRight: 'coauth:approve' },
      })
    ).resolves.toEqual({ ok: false, reason: 'INVALID' });
    // DEV-1055: the strike is charged atomically before the check and is kept.
    expect(db.credential).toMatchObject({ failedAttempts: 1, lockedUntil: null });
    expect(db.restaurantOperatorCredential.update).not.toHaveBeenCalled();
  });

  it('keeps operator sign-in on the PIN alone', async () => {
    const db = fakeDb();
    vi.mocked(verifyOperatorCredential).mockResolvedValueOnce(true);
    await expect(
      authenticateOperator(db as never, {
        staffProfileId: 'staff-manager',
        type: 'PIN',
        secret: '1234',
        now,
      })
    ).resolves.toMatchObject({ ok: true });
    expect(verifyApprovalSecret).not.toHaveBeenCalled();
  });
});
