/**
 * DEV-959B — the member-edit paths of the tenant routers (organization page, team screen,
 * invitations) run their writes through the pharmacy access guard when the organization is a
 * pharmacy, so a role change there passes exactly the rules the tick boxes do. Other business
 * types are unchanged.
 */
import 'server-only';

import { TRPCError } from '@trpc/server';
import {
  admittedBranchIds,
  CONVERTED_ACCESS_AWAITING_OWNER_REFUSAL,
  hasUnkeptConvertedAccess,
  isAdmittedBranch,
  type BranchActor,
} from '@/lib/pharmacy/branch-admission';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  refuseSupportSessionPin,
  rethrowAccessChange,
  verifyAccessPin,
} from '@/lib/team/member-sub-role-edit';
import { guardPharmacyAccessChange } from '@/lib/team/pharmacy-access-guard';
import type { TRPCContext } from './trpc';

type AccessContext = {
  entitlements: { vertical?: string | null };
  session: { user: { id: string; organizationId?: string; isSupportSession?: boolean } };
  support?: unknown;
};

function isSupportContext(ctx: AccessContext): boolean {
  return Boolean(ctx.support || ctx.session.user.isSupportSession);
}

export function isPharmacyContext(ctx: AccessContext): boolean {
  return ctx.entitlements.vertical === 'PHARMACY';
}

/** The editor's fresh PIN on the shared verifier, for a pharmacy; false when none was given. */
export async function verifyMemberEditPin(
  ctx: AccessContext,
  organizationId: string,
  pin: string | null | undefined,
  action: string
): Promise<boolean> {
  if (!isPharmacyContext(ctx) || !pin) return false;
  // Before the PIN is checked: a support session must never strike the member's PIN.
  refuseSupportSessionPin({ supportSession: isSupportContext(ctx) });
  return verifyAccessPin({ organizationId, actorId: ctx.session.user.id, pin, action });
}

/**
 * Runs `write` in `tx`; in a pharmacy, inside the access guard, which refuses (and so rolls
 * back) any change the editor may not make.
 */
export async function guardMemberEdit<T>(
  ctx: AccessContext,
  tx: ScopedDb,
  input: {
    organizationId: string;
    /** The person, or a function that finds them under the organisation lock. */
    targetId: string | null | (() => Promise<string | null>);
    pinVerified: boolean;
    action: string;
    describe: (name: string) => string;
    /** Record the owner's approval even when nothing changes (a re-sent invitation). */
    recordApproval?: boolean;
    /** The write issues an invitation (again): everything it gives is checked as given now. */
    reissue?: boolean;
    /** Extra audit metadata; getters are read when the audit row is written. */
    metadata?: Record<string, unknown>;
  },
  write: () => Promise<{ targetId: string; value: T }>
): Promise<T> {
  if (!isPharmacyContext(ctx)) return (await write()).value;
  try {
    const { value } = await guardPharmacyAccessChange(
      tx,
      {
        organizationId: input.organizationId,
        actor: {
          kind: 'member',
          id: ctx.session.user.id,
          supportSession: isSupportContext(ctx),
        },
        targetId: input.targetId,
        pinVerified: input.pinVerified,
        mode: 'role',
        action: input.action,
        describe: input.describe,
        recordApproval: input.recordApproval,
        reissue: input.reissue,
        metadata: input.metadata,
      },
      write
    );
    return value;
  } catch (error) {
    rethrowAccessChange(error);
  }
}

const BRANCH_REFUSAL =
  'This branch is outside your access. Ask the pharmacy owner to assign you to it.';

/** The session's tenant and person, never a payload's. */
function branchActor(ctx: TRPCContext): BranchActor {
  const organizationId = ctx.entitlements?.organizationId;
  const actorId = ctx.session?.user?.id;
  if (!organizationId || !actorId || ctx.session?.user?.organizationId !== organizationId)
    throw new TRPCError({ code: 'FORBIDDEN', message: BRANCH_REFUSAL });
  return { organizationId, actorId };
}

/**
 * P05a: refuses `branchId` unless the session's person is the tenant owner or holds an
 * active assignment to it (`isAdmittedBranch`). A custom role that grants administration
 * does not reach other branches. Pass the transaction client as `db` inside one.
 */
export async function requireAdmittedBranch(
  ctx: TRPCContext,
  branchId: string,
  db: ScopedDb = ctx.db
): Promise<void> {
  const actor = branchActor(ctx);
  if (await isAdmittedBranch(db, actor, branchId)) return;
  // Text only: say who can confirm access that is waiting for the owner. The decision is the same.
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: (await hasUnkeptConvertedAccess(db, actor, branchId))
      ? CONVERTED_ACCESS_AWAITING_OWNER_REFUSAL
      : BRANCH_REFUSAL,
  });
}

/** Of the tenant's active branches, the ids the session's person is admitted to. */
export function admittedBranchIdsFor(
  ctx: TRPCContext,
  db: ScopedDb = ctx.db
): Promise<Set<string>> {
  return admittedBranchIds(db, branchActor(ctx));
}
