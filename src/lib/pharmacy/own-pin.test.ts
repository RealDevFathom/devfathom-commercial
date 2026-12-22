import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { can } from '@/lib/abac';
import { requirePasswordReauthentication } from '@/lib/password-reauthentication';
import {
  issueOperatorCredential,
  revokeOperatorCredential,
  rotateOperatorCredential,
} from '@/lib/restaurant/credential-lifecycle';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  managesStaffPins,
  pinResetDenial,
  readOwnPinState,
  resetMemberPin,
  saveOwnPin,
  setOwnPinWithPassword,
  type PinResetParty,
} from './own-pin';

vi.mock('@/lib/abac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/abac')>()),
  can: vi.fn(),
}));
vi.mock('@/lib/password-reauthentication', () => ({ requirePasswordReauthentication: vi.fn() }));
vi.mock('@/lib/restaurant/credential-lifecycle', () => ({
  issueOperatorCredential: vi.fn(),
  rotateOperatorCredential: vi.fn(),
  revokeOperatorCredential: vi.fn(),
}));

const organizationId = 'business-a';
const userId = 'user-a';
const pin = '4826';
const account = { organizationId, userId };
const passwordInput = { ...account, pin, confirmPin: pin, currentPassword: 'synthetic password' };
const now = new Date('2026-11-01T10:00:00.000Z');

const activePinScope = {
  organizationId,
  type: 'PIN',
  deviceId: null,
  revokedAt: null,
  staffProfile: { organizationId, userId, status: 'ACTIVE' },
};

function fakeDb() {
  const raw = vi.fn().mockResolvedValue([{ name: '  Synthetic cashier  ' }]);
  const credentials = {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
  };
  const profiles = {
    findFirst: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue({ id: 'created-profile' }),
  };
  const users = { findFirst: vi.fn().mockResolvedValue({ phone: null }) };
  const transaction = vi.fn(<T>(work: (client: ScopedDb) => Promise<T>) => work(tx));
  const tx = {
    $queryRaw: raw,
    restaurantOperatorCredential: credentials,
    restaurantStaffProfile: profiles,
  } as unknown as ScopedDb;
  const db = { ...tx, $transaction: transaction, user: users } as unknown as ScopedDb;
  return { db, tx, raw, credentials, profiles, users, transaction };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(can).mockResolvedValue(false);
});

describe('read own PIN state', () => {
  it.each([
    [null, 'NOT_SET'],
    [{ id: 'revoked-pin' }, 'RESET'],
  ])('distinguishes no enrollment from reset (%s)', async (revoked, state) => {
    const { db, credentials } = fakeDb();
    credentials.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(revoked);
    await expect(readOwnPinState(db, organizationId, userId, now)).resolves.toEqual({
      state,
      locked: false,
      lockedUntil: null,
    });
    expect(credentials.findFirst).toHaveBeenNthCalledWith(1, {
      where: activePinScope,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { failedAttempts: true, lockedUntil: true, approvalPinMustChange: true },
    });
    expect(credentials.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        ...activePinScope,
        revokedAt: { not: null },
        staffProfile: { organizationId, userId },
      },
      select: { id: true },
    });
  });

  it.each([
    { label: 'no deadline', offset: null, locked: false },
    { label: 'past deadline', offset: -1, locked: false },
    { label: 'deadline exactly now', offset: 0, locked: false },
    { label: 'one millisecond remaining', offset: 1, locked: true },
  ])('gives active PIN priority over reset history, with $label', async ({ offset, locked }) => {
    const { db, credentials } = fakeDb();
    const lockedUntil = offset === null ? null : new Date(now.getTime() + offset);
    credentials.findFirst
      .mockResolvedValueOnce({ failedAttempts: 5, lockedUntil })
      .mockResolvedValueOnce({ id: 'older-pin' });
    await expect(readOwnPinState(db, organizationId, userId, now)).resolves.toEqual({
      state: 'SET',
      locked,
      lockedUntil: locked ? lockedUntil : null,
    });
  });
});

describe('save own PIN', () => {
  it('refuses an absent account before querying or writing credentials', async () => {
    const { db, raw, credentials, profiles } = fakeDb();
    raw.mockResolvedValue([]);
    await expect(saveOwnPin(db, { ...account, pin })).rejects.toMatchObject({
      name: 'OwnPinError',
      reason: 'NOT_FOUND',
    });
    expect(raw).toHaveBeenCalledWith(expect.any(Array), userId, organizationId);
    expect(raw.mock.calls[0]?.[0].join('?')).toContain(
      'WHERE id=? AND "organizationId"=? FOR UPDATE'
    );
    expect(credentials.findMany).not.toHaveBeenCalled();
    expect(profiles.create).not.toHaveBeenCalled();
    expect(issueOperatorCredential).not.toHaveBeenCalled();
  });

  it('rotates the active PIN on each linked profile without issuing or changing any profile', async () => {
    const { db, raw, credentials, profiles } = fakeDb();
    credentials.findMany.mockResolvedValue([
      { id: 'current-pin', staffProfileId: 'current-profile' },
      { id: 'other-pin', staffProfileId: 'other-profile' },
    ]);
    vi.mocked(rotateOperatorCredential).mockResolvedValue({ id: 'current-pin' } as Awaited<
      ReturnType<typeof rotateOperatorCredential>
    >);
    await expect(saveOwnPin(db, { ...account, pin })).resolves.toEqual({
      action: 'changed',
      credentialId: 'current-pin',
      staffProfileId: 'current-profile',
    });
    expect(raw.mock.invocationCallOrder[0]).toBeLessThan(
      credentials.findMany.mock.invocationCallOrder[0]!
    );
    expect(credentials.findMany).toHaveBeenCalledExactlyOnceWith({
      where: activePinScope,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, staffProfileId: true },
    });
    expect(rotateOperatorCredential).toHaveBeenCalledTimes(2);
    for (const credentialId of ['current-pin', 'other-pin']) {
      expect(rotateOperatorCredential).toHaveBeenCalledWith(db, {
        credentialId,
        secret: pin,
        memberSelectedApprovalPin: true,
      });
    }
    expect(profiles.findFirst).not.toHaveBeenCalled();
    expect(issueOperatorCredential).not.toHaveBeenCalled();
  });

  it('issues a device-independent PIN on an existing active profile', async () => {
    const { db, profiles } = fakeDb();
    profiles.findFirst.mockResolvedValue({ id: 'existing-profile' });
    vi.mocked(issueOperatorCredential).mockResolvedValue({ id: 'new-pin' } as Awaited<
      ReturnType<typeof issueOperatorCredential>
    >);
    await expect(saveOwnPin(db, { ...account, pin })).resolves.toEqual({
      action: 'created',
      credentialId: 'new-pin',
      staffProfileId: 'existing-profile',
    });
    expect(profiles.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId, userId, status: 'ACTIVE' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    expect(profiles.create).not.toHaveBeenCalled();
    expect(issueOperatorCredential).toHaveBeenCalledExactlyOnceWith(db, {
      staffProfileId: 'existing-profile',
      type: 'PIN',
      memberSelectedApprovalPin: true,
      secret: pin,
    });
  });

  it.each(['SUSPENDED', 'ARCHIVED'])('does not replace a %s profile', async (status) => {
    const { db, profiles } = fakeDb();
    profiles.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ status });
    await expect(saveOwnPin(db, { ...account, pin })).rejects.toMatchObject({
      name: 'OwnPinError',
      reason: 'PROFILE_INACTIVE',
    });
    expect(profiles.findFirst).toHaveBeenNthCalledWith(2, { where: account });
    expect(profiles.create).not.toHaveBeenCalled();
    expect(issueOperatorCredential).not.toHaveBeenCalled();
  });

  it.each([
    ['  Synthetic cashier  ', 'Synthetic cashier'],
    [null, 'Pharmacy staff'],
    ['', 'Pharmacy staff'],
    ['  ', 'Pharmacy staff'],
  ])('creates an unassigned profile using account display name %j', async (name, displayName) => {
    const { db, raw, profiles } = fakeDb();
    raw.mockResolvedValue([{ name }]);
    vi.mocked(issueOperatorCredential).mockResolvedValue({ id: 'new-pin' } as Awaited<
      ReturnType<typeof issueOperatorCredential>
    >);
    await expect(saveOwnPin(db, { ...account, pin })).resolves.toEqual({
      action: 'created',
      credentialId: 'new-pin',
      staffProfileId: 'created-profile',
    });
    expect(profiles.create).toHaveBeenCalledExactlyOnceWith({
      data: { ...account, displayName, primaryBranchId: null, status: 'ACTIVE' },
      select: { id: true },
    });
  });
});

describe('set own PIN with password', () => {
  it.each([
    { label: 'empty', value: '', confirmation: '', message: '4 to 8 digits' },
    { label: 'below minimum', value: '482', confirmation: '482', message: '4 to 8 digits' },
    { label: 'negative', value: '-4826', confirmation: '-4826', message: '4 to 8 digits' },
    {
      label: 'above maximum',
      value: '482695731',
      confirmation: '482695731',
      message: '4 to 8 digits',
    },
    { label: 'easy to guess', value: '0000', confirmation: '0000', message: 'too easy to guess' },
    {
      label: 'phone tail',
      value: '7209',
      confirmation: '7209',
      message: 'end of your phone number',
    },
    { label: 'confirmation mismatch', value: pin, confirmation: '', message: 'do not match' },
  ])(
    'rejects a PIN that is $label before authentication or a transaction',
    async ({ value, confirmation, message }) => {
      const { db, transaction, users } = fakeDb();
      users.findFirst.mockResolvedValue({ phone: '+1 202 555 7209' });
      await expect(
        setOwnPinWithPassword(db, { ...passwordInput, pin: value, confirmPin: confirmation })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining(message) });
      expect(users.findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id: userId, organizationId },
        select: { phone: true },
      });
      expect(requirePasswordReauthentication).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    }
  );

  it.each(['FORBIDDEN', 'TOO_MANY_REQUESTS'] as const)(
    'propagates password refusal %s without saving',
    async (code) => {
      const { db, transaction } = fakeDb();
      const error = new TRPCError({ code });
      vi.mocked(requirePasswordReauthentication).mockRejectedValue(error);
      await expect(setOwnPinWithPassword(db, passwordInput)).rejects.toBe(error);
      expect(transaction).not.toHaveBeenCalled();
      expect(issueOperatorCredential).not.toHaveBeenCalled();
    }
  );

  it.each([pin, '04826957'])(
    'authenticates first and saves a boundary-length PIN %s in the transaction',
    async (value) => {
      const { db, tx, transaction } = fakeDb();
      vi.mocked(issueOperatorCredential).mockResolvedValue({ id: 'created-pin' } as Awaited<
        ReturnType<typeof issueOperatorCredential>
      >);
      await expect(
        setOwnPinWithPassword(db, { ...passwordInput, pin: value, confirmPin: value })
      ).resolves.toEqual({
        action: 'created',
        credentialId: 'created-pin',
        staffProfileId: 'created-profile',
      });
      expect(requirePasswordReauthentication).toHaveBeenCalledExactlyOnceWith(db, {
        ...account,
        password: passwordInput.currentPassword,
        purpose: 'pharmacy-pin',
      });
      expect(vi.mocked(requirePasswordReauthentication).mock.invocationCallOrder[0]).toBeLessThan(
        transaction.mock.invocationCallOrder[0]!
      );
      expect(issueOperatorCredential).toHaveBeenCalledExactlyOnceWith(tx, {
        staffProfileId: 'created-profile',
        type: 'PIN',
        memberSelectedApprovalPin: true,
        secret: value,
      });
    }
  );
});

describe('reset a member PIN', () => {
  it('returns zero and performs no revocation when no matching PIN exists', async () => {
    const { db } = fakeDb();
    await expect(resetMemberPin(db, account)).resolves.toBe(0);
    expect(revokeOperatorCredential).not.toHaveBeenCalled();
  });

  it('locks the scoped member first and gives every matching PIN the same revocation instant', async () => {
    const { db, raw, credentials } = fakeDb();
    credentials.findMany.mockResolvedValue([{ id: 'old-pin' }, { id: 'new-pin' }]);
    await expect(resetMemberPin(db, { ...account, now })).resolves.toBe(2);
    expect(raw).toHaveBeenCalledWith(expect.any(Array), userId, organizationId);
    expect(raw.mock.calls[0]?.[0].join('?')).toContain(
      'WHERE id=? AND "organizationId"=? FOR UPDATE'
    );
    expect(raw.mock.invocationCallOrder[0]).toBeLessThan(
      credentials.findMany.mock.invocationCallOrder[0]!
    );
    expect(credentials.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { ...activePinScope, staffProfile: { organizationId, userId } },
      select: { id: true },
    });
    expect(revokeOperatorCredential).toHaveBeenCalledTimes(2);
    expect(revokeOperatorCredential).toHaveBeenNthCalledWith(1, db, {
      credentialId: 'old-pin',
      now,
    });
    expect(revokeOperatorCredential).toHaveBeenNthCalledWith(2, db, {
      credentialId: 'new-pin',
      now,
    });
  });

  it('uses the server clock when no revocation instant is supplied', async () => {
    const { db, credentials } = fakeDb();
    credentials.findMany.mockResolvedValue([{ id: 'old-pin' }]);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(now);
      await expect(resetMemberPin(db, account)).resolves.toBe(1);
      expect(revokeOperatorCredential).toHaveBeenCalledExactlyOnceWith(db, {
        credentialId: 'old-pin',
        now,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

const member: PinResetParty = {
  id: 'member',
  status: 'ACTIVE',
  role: 'EMPLOYEE',
  permissionOverrides: [],
};
const admin: PinResetParty = { ...member, id: 'admin', role: 'ADMIN' };
const owner: PinResetParty = {
  ...member,
  id: 'owner',
  organizationRole: { key: 'owner', isSystem: true, permissions: [] },
};

describe('PIN reset authority', () => {
  it.each([
    { label: 'inactive admin', actor: { ...admin, status: 'ON_LEAVE' }, allowed: false },
    { label: 'admin', actor: admin, allowed: true },
    { label: 'system owner', actor: owner, allowed: true },
  ])('directly decides the status of $label', async ({ actor, allowed }) => {
    const { db } = fakeDb();
    await expect(managesStaffPins(db, actor)).resolves.toBe(allowed);
    expect(can).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'uses the live staff-management decision (%s) for a member',
    async (allowed) => {
      const { db } = fakeDb();
      vi.mocked(can).mockResolvedValue(allowed);
      await expect(managesStaffPins(db, member)).resolves.toBe(allowed);
      expect(can).toHaveBeenCalledExactlyOnceWith(
        { id: member.id, status: 'ACTIVE', role: 'EMPLOYEE', department: null },
        'staff:manage',
        undefined,
        { db, source: 'TRPC' }
      );
    }
  );

  it('refuses self-reset even for the owner, and refuses a member without staff-management rights', async () => {
    const { db } = fakeDb();
    await expect(pinResetDenial(db, owner, owner)).resolves.toBe(
      'Change your own PIN under Your PIN.'
    );
    expect(can).not.toHaveBeenCalled();
    await expect(pinResetDenial(db, member, admin)).resolves.toBe(
      'Only the owner or a manager who manages staff can reset a PIN.'
    );
  });

  it.each([owner, { ...admin, id: 'peer-admin' }])('refuses admin reset of $id', async (target) => {
    const { db } = fakeDb();
    await expect(pinResetDenial(db, admin, target)).resolves.toBe(
      "Only the owner can reset this person's PIN."
    );
  });

  it('permits the owner to reset an admin, and lets an admin or delegated manager reset an ordinary member', async () => {
    const { db } = fakeDb();
    const manager = { ...member, id: 'manager' };
    vi.mocked(can).mockResolvedValue(true);
    await expect(pinResetDenial(db, owner, admin)).resolves.toBeNull();
    await expect(pinResetDenial(db, admin, member)).resolves.toBeNull();
    await expect(pinResetDenial(db, manager, member)).resolves.toBeNull();
    await expect(pinResetDenial(db, manager, owner)).resolves.toBe(
      "Only the owner can reset this person's PIN."
    );
    await expect(pinResetDenial(db, manager, admin)).resolves.toBe(
      "Only the owner can reset this person's PIN."
    );
  });

  it('in pharmacy the owner rule is all-capability access AND role ADMIN: a non-administrator on the Owner template cannot reset an administrator or the owner', async () => {
    const { db } = fakeDb();
    const templateOwner = { ...owner, id: 'template-owner', role: 'EMPLOYEE' };
    const realOwner = { ...owner, id: 'real-owner', role: 'ADMIN' };
    const message = "Only the owner can reset this person's PIN.";
    await expect(pinResetDenial(db, templateOwner, admin, 'business-a')).resolves.toBe(message);
    await expect(pinResetDenial(db, templateOwner, realOwner, 'business-a')).resolves.toBe(message);
  });
});
