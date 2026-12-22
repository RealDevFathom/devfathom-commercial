import 'server-only';

import { TRPCError } from '@trpc/server';

import type { AuthzDb } from '@/lib/authz';
import { can, subjectFromSession } from '@/lib/abac';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import {
  approvalAuthenticatorPartySelect,
  type ApprovalAuthenticatorParty,
} from '@/lib/approval-authenticator';
import {
  issueOperatorCredential,
  revokeOperatorCredential,
  rotateOperatorCredential,
} from '@/lib/restaurant/credential-lifecycle';
import { isLockedOut } from '@/lib/restaurant/operator-credentials';
import { requirePasswordReauthentication } from '@/lib/password-reauthentication';
import {
  admittedBranchIds,
  CONVERTED_ACCESS_AWAITING_OWNER_REFUSAL,
  hasUnkeptConvertedAccess,
  isBranchOwner,
  GROUP_B_REACH,
  reachesAllBranches,
} from '@/lib/pharmacy/branch-admission';
import { ownPinProblem } from '@/lib/pharmacy/own-pin-policy';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * DEV-931 — a person's own approval PIN in the pharmacy.
 *
 * There is one PIN store: the operator credential (`restaurant_operator_credentials`) on the
 * staff profile linked to the person's web login, device-independent, type PIN. It is the
 * credential every pharmacy approval already verifies (`verifyOwnerExportPin`, the counter,
 * refund, witness and purchase approvals), so this module only creates, changes and resets
 * it through the existing lifecycle (`credential-lifecycle.ts`), which hashes with bcrypt,
 * enforces the 4 to 8 digit floor and keeps the shared lockout counters. Nothing here
 * returns, logs or stores a PIN.
 */

export type OwnPinState = {
  /** SET: an active PIN. NOT_SET: none yet. RESET: a manager reset it; set a new one. */
  state: 'SET' | 'NOT_SET' | 'RESET';
  mustChange?: true;
  locked: boolean;
  lockedUntil: Date | null;
};

const activePin = (organizationId: string, userId: string) =>
  ({
    organizationId,
    type: 'PIN',
    deviceId: null,
    revokedAt: null,
    staffProfile: { organizationId, userId, status: 'ACTIVE' },
  }) as const;

export async function readOwnPinState(
  db: ScopedDb,
  organizationId: string,
  userId: string,
  now: Date = new Date()
): Promise<OwnPinState> {
  const [active, revoked] = await Promise.all([
    db.restaurantOperatorCredential.findFirst({
      where: activePin(organizationId, userId),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { failedAttempts: true, lockedUntil: true, approvalPinMustChange: true },
    }),
    db.restaurantOperatorCredential.findFirst({
      where: {
        organizationId,
        type: 'PIN',
        deviceId: null,
        revokedAt: { not: null },
        staffProfile: { organizationId, userId },
      },
      select: { id: true },
    }),
  ]);
  if (!active) return { state: revoked ? 'RESET' : 'NOT_SET', locked: false, lockedUntil: null };
  const locked = isLockedOut(active, now);
  return {
    state: 'SET',
    ...(active.approvalPinMustChange && { mustChange: true as const }),
    locked,
    lockedUntil: locked ? active.lockedUntil : null,
  };
}

export class OwnPinError extends Error {
  constructor(
    message: string,
    readonly reason: 'PROFILE_INACTIVE' | 'NOT_FOUND'
  ) {
    super(message);
    this.name = 'OwnPinError';
  }
}

/**
 * Create or change the signed-in person's own PIN. Run inside one transaction: the person's
 * user row is locked first, so two simultaneous saves cannot both create a credential.
 * Creating gives a person without a staff profile one (no role, no branch grant); a
 * suspended or archived profile is refused. Changing rotates the live credential in place,
 * which also clears its strikes.
 */
export async function saveOwnPin(
  db: ScopedDb,
  input: { organizationId: string; userId: string; pin: string }
): Promise<{ action: 'created' | 'changed'; credentialId: string; staffProfileId: string }> {
  const { organizationId, userId } = input;
  const user = await db.$queryRaw<Array<{ name: string | null }>>`
    SELECT name FROM users WHERE id=${userId} AND "organizationId"=${organizationId} FOR UPDATE`;
  if (!user[0]) throw new OwnPinError('Your account was not found.', 'NOT_FOUND');
  const [current, ...otherProfiles] = await db.restaurantOperatorCredential.findMany({
    where: activePin(organizationId, userId),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, staffProfileId: true },
  });
  if (current) {
    // Older accounts can have several linked staff profiles. Each approval surface
    // must see the member's new PIN, including surfaces that select by profile.
    for (const credential of [current, ...otherProfiles]) {
      await rotateOperatorCredential(db, {
        credentialId: credential.id,
        secret: input.pin,
        memberSelectedApprovalPin: true,
      });
    }
    return { action: 'changed', credentialId: current.id, staffProfileId: current.staffProfileId };
  }
  const activeProfile = await db.restaurantStaffProfile.findFirst({
    where: { organizationId, userId, status: 'ACTIVE' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  let staffProfileId = activeProfile?.id;
  if (!staffProfileId) {
    // A suspended or archived profile is a decision someone made; never work around it.
    if (await db.restaurantStaffProfile.findFirst({ where: { organizationId, userId } }))
      throw new OwnPinError(
        'Your staff profile is not active. Ask the owner or a manager to restore it.',
        'PROFILE_INACTIVE'
      );
    // No primary branch: restaurant terminal sign-in only admits an operator whose primary
    // branch is the terminal's branch (`authenticateOperator`), so a PIN created here can
    // approve pharmacy actions but can never unlock a restaurant terminal. No role, no grant.
    const created = await db.restaurantStaffProfile.create({
      data: {
        organizationId,
        userId,
        displayName: user[0].name?.trim() || 'Pharmacy staff',
        primaryBranchId: null,
        status: 'ACTIVE',
      },
      select: { id: true },
    });
    staffProfileId = created.id;
  }
  const issued = await issueOperatorCredential(db, {
    staffProfileId,
    type: 'PIN',
    memberSelectedApprovalPin: true,
    secret: input.pin,
  });
  return { action: 'created', credentialId: issued.id, staffProfileId };
}

type OwnPinInput = {
  organizationId: string;
  userId: string;
  currentPassword: string;
  pin: string;
  confirmPin: string;
};

/**
 * The one way a person sets their own PIN, for every screen that offers it ("Your PIN", the
 * purchasing approval-PIN step): the PIN rules first (format, easy PINs, their own phone
 * number), then their account password checked on the server and rate limited, then the
 * save in its own transaction. The caller refuses support sessions and skips audit input.
 */
export async function setOwnPinWithPassword(
  db: ScopedDb,
  input: OwnPinInput
): Promise<{ action: 'created' | 'changed'; credentialId: string; staffProfileId: string }> {
  const { organizationId, userId } = input;
  await requireOwnPinPassword(db, input);
  return db.$transaction((tx) =>
    saveOwnPin(tx as unknown as ScopedDb, { organizationId, userId, pin: input.pin })
  );
}

export async function requireOwnPinPassword(db: ScopedDb, input: OwnPinInput) {
  const { organizationId, userId } = input;
  const person = await db.user.findFirst({
    where: { id: userId, organizationId },
    select: { phone: true },
  });
  const problem = ownPinProblem(input.pin, input.confirmPin, { phone: person?.phone });
  if (problem) throw new TRPCError({ code: 'BAD_REQUEST', message: problem });
  await requirePasswordReauthentication(db, {
    organizationId,
    userId,
    password: input.currentPassword,
    purpose: 'pharmacy-pin',
  });
}

export async function readPinResetParty(db: ScopedDb, organizationId: string, userId: string) {
  return db.user.findFirst({
    where: { id: userId, organizationId },
    select: { ...approvalAuthenticatorPartySelect(), department: true },
  });
}

export async function requireMemberPinReset(
  db: ScopedDb,
  input: {
    organizationId: string;
    actorId: string;
    targetId: string;
    currentPassword: string;
    scope: 'approval' | 'terminal';
  }
) {
  const { organizationId, actorId, targetId } = input;
  await requirePasswordReauthentication(db, {
    organizationId,
    userId: actorId,
    password: input.currentPassword,
    purpose: 'pharmacy-pin',
  });
  // Check the grant first so an unauthorized caller cannot learn whether a member exists.
  const actor = await readPinResetParty(db, organizationId, actorId);
  if (!actor || !(await managesStaffPins(db, actor)))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only the owner or a manager who manages staff can reset a PIN.',
    });
  const target = await readPinResetParty(db, organizationId, targetId);
  if (!target) throw new TRPCError({ code: 'NOT_FOUND', message: 'Staff member not found.' });
  // Both Settings routes manage the same PIN. Device credentials use restaurant branch checks.
  const denial = await pinResetDenial(
    db,
    actor,
    target,
    input.scope === 'approval' ? organizationId : undefined
  );
  if (denial) throw new TRPCError({ code: 'FORBIDDEN', message: denial });
}

/**
 * Reset (revoke) another person's PIN. The person then creates a new one themselves; the
 * resetter never sets or sees it. Returns how many live PINs were revoked.
 */
export async function resetMemberPin(
  db: ScopedDb,
  input: { organizationId: string; userId: string; now?: Date }
): Promise<number> {
  const { organizationId, userId } = input;
  await db.$queryRaw`SELECT id FROM users WHERE id=${userId} AND "organizationId"=${organizationId} FOR UPDATE`;
  const live = await db.restaurantOperatorCredential.findMany({
    where: {
      organizationId,
      type: 'PIN',
      deviceId: null,
      revokedAt: null,
      staffProfile: { organizationId, userId },
    },
    select: { id: true },
  });
  const now = input.now ?? new Date();
  for (const credential of live)
    await revokeOperatorCredential(db, { credentialId: credential.id, now });
  return live.length;
}

/** The member data `pinResetDenial` reads, loaded live (see `approvalAuthenticatorPartySelect`). */
export type PinResetParty = ApprovalAuthenticatorParty & { department?: string | null };

/** True for the owner, an administrator, or a member granted the staff-management right. */
export async function managesStaffPins(db: ScopedDb, actor: PinResetParty): Promise<boolean> {
  if (actor.status !== 'ACTIVE') return false;
  if (hasAllCapabilityAccess(actor) || actor.role === 'ADMIN') return true;
  return can(subjectFromSession(actor), 'staff:manage', undefined, {
    db: db as unknown as AuthzDb,
    source: 'TRPC',
  });
}

/**
 * Who may reset whose PIN:
 *   - nobody resets their own here (they change it on "Your PIN" with their password);
 *   - the owner (the live all-capability identity) may reset anyone else;
 *   - an administrator, or a member granted `staff:manage`, may reset only a member below
 *     them: never another administrator or the owner;
 *   - nobody else may reset anyone;
 *   - unless the actor is the tenant owner, they must share at least one active branch
 *     with the member (checked when `organizationId` is given: the pharmacy callers).
 * Returns a refusal, or null when the reset may proceed.
 */
export async function pinResetDenial(
  db: ScopedDb,
  actor: PinResetParty,
  target: PinResetParty,
  organizationId?: string
): Promise<string | null> {
  if (actor.id === target.id) return 'Change your own PIN under Your PIN.';
  if (!(await managesStaffPins(db, actor)))
    return 'Only the owner or a manager who manages staff can reset a PIN.';
  const allCapability = hasAllCapabilityAccess(actor);
  // The restaurant caller has no pharmacy branches and passes no organisation.
  if (allCapability && !organizationId) return null;
  // In pharmacy the owner is all-capability access AND role ADMIN (the one owner rule): a
  // non-administrator on the Owner template is not the owner and may not reset an administrator.
  const isOwner = allCapability && (!organizationId || actor.role === 'ADMIN');
  if (!isOwner && (hasAllCapabilityAccess(target) || target.role === 'ADMIN'))
    return "Only the owner can reset this person's PIN.";
  if (!organizationId) return null;
  const scope = { organizationId };
  // The owner (all-capability access AND role ADMIN) or a holder of the all-branches grant resets
  // across branches; everyone else only for a member who shares one of their reached branches.
  if (await isBranchOwner(db, { ...scope, actorId: actor.id })) return null;
  if (await reachesAllBranches(db, { ...scope, actorId: actor.id }, GROUP_B_REACH)) return null;
  const actorBranches = await admittedBranchIds(db, { ...scope, actorId: actor.id });
  const shared =
    actorBranches.size > 0 &&
    (await db.pharmacyBranchAssignment.findFirst({
      where: {
        organizationId,
        userId: target.id,
        active: true,
        branchId: { in: [...actorBranches] },
      },
      select: { id: true },
    }));
  if (shared) return null;
  if (await hasUnkeptConvertedAccess(db, { ...scope, actorId: actor.id }))
    return CONVERTED_ACCESS_AWAITING_OWNER_REFUSAL;
  return 'You can only reset the PIN of someone who works at one of your branches.';
}
