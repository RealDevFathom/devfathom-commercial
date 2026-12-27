import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { hash } from 'bcryptjs';
import { TRPCError } from '@trpc/server';
import type { PrismaClient } from '@/generated/prisma/client';
import { router, publicProcedure } from '../trpc';
import { anonymousTokenInput, invitationAcceptInput } from '@/lib/auth/anonymous-inputs';
import { hashInviteToken } from '@/lib/invite-token';
import { captureServerEvent } from '@/lib/posthog-server';
import { INVITATION_GENERIC_MESSAGE } from '@/lib/auth/anonymous-access';
import { RESET_PARTY_SELECT } from '@/lib/auth/admin-password-reset';
import { canGrantRole, loadRoleGrantIssuer } from '@/lib/team/invitation-authority';
import { supportsStaffConsoleInvitations } from '@/lib/vertical-catalog';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  AccessChangeError,
  guardPharmacyInvitationAcceptance,
  INVITATION_NEEDS_OWNER_MESSAGE,
} from '@/lib/team/pharmacy-access-guard';

// Public (unauthenticated) procedures backing the /invite/[token] page. An
// invited user has status INVITED and a null password — they cannot sign in
// until they accept here, which sets their password and flips them to ACTIVE.
//
// These are now reachable with no session at all (see the `/api/trpc` handler),
// so every rejection answers with ONE message. The previous copy distinguished
// "invalid or already used" from "expired", which told an unauthenticated caller
// whether a token had ever existed. `INVITATION_GENERIC_MESSAGE` is shared with
// the fallback router the transport uses when a token names no tenant, so all
// three outcomes are indistinguishable.

function invalidInvitation() {
  return new TRPCError({ code: 'NOT_FOUND', message: INVITATION_GENERIC_MESSAGE });
}

// Resolve a raw token to its still-valid invitation (+ the user it belongs to),
// or throw the uniform error.
async function loadPendingInvitation(db: PrismaClient, token: string) {
  const invitation = await db.invitation.findUnique({
    where: { tokenHash: hashInviteToken(token) },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          title: true,
          department: true,
          role: true,
          status: true,
          organization: { select: { isDemo: true, vertical: true } },
        },
      },
    },
  });

  if (
    !invitation ||
    invitation.acceptedAt ||
    invitation.user.status !== 'INVITED' ||
    invitation.user.organization.isDemo
  ) {
    throw invalidInvitation();
  }
  if (invitation.expiresAt.getTime() <= Date.now()) throw invalidInvitation();
  return invitation;
}

export const invitationsRouter = router({
  // Fetch the read-only details to render on the accept page.
  get: publicProcedure.input(anonymousTokenInput).query(async ({ ctx, input }) => {
    const { user } = await loadPendingInvitation(ctx.db, input.token);
    return {
      name: user.name,
      email: user.email,
      title: user.title,
      department: user.department,
      role: user.role,
    };
  }),

  // Accept: set the user's own password + optional profile, activate the account.
  // Identity fields (name/email/title/department/role) are admin-controlled and
  // intentionally NOT accepted here.
  accept: publicProcedure
    .meta(refuseSupportSession)
    .input(invitationAcceptInput)
    .mutation(async ({ ctx, input }) => {
      const invitation = await loadPendingInvitation(ctx.db, input.token);
      const hashed = await hash(input.password, 12);

      // Hash BEFORE opening the transaction.
      //
      // bcrypt at cost 12 takes on the order of a quarter of a second, and an
      // interactive transaction pins one pooled connection for its whole
      // lifetime. Hashing inside it meant every concurrent acceptance held a
      // connection idle for that entire time, so a burst of invitations could
      // exhaust the pool and stall unrelated tenant traffic. The read above
      // already rejects missing, accepted, and expired tokens without hashing,
      // so the work moved here is only ever spent on a token that looked usable.
      const accepted = await ctx.db.$transaction(async (tx) => {
        // Issuance and directory changes take this lock before writing the invitation.
        await tx.$queryRaw`SELECT "id" FROM "organizations" WHERE "id" = ${invitation.organizationId} FOR UPDATE`;

        // Read the clock after waiting for the lock. Use that instant for both
        // the expiration check and the acceptance timestamp.
        const now = new Date();
        const target = await tx.user.findUnique({
          where: { id: invitation.userId },
          select: { ...RESET_PARTY_SELECT, organizationRoleId: true, email: true },
        });
        if (!target || target.email !== invitation.email || target.status !== 'INVITED') {
          throw invalidInvitation();
        }
        const vertical = invitation.user.organization.vertical;
        const refuseGrant = () =>
          new TRPCError({
            code: 'FORBIDDEN',
            message:
              vertical === 'PHARMACY'
                ? INVITATION_NEEDS_OWNER_MESSAGE
                : 'This invitation needs to be confirmed again. Ask a workspace administrator to send you a new invitation.',
          });
        if (invitation.invitedById) {
          const issuer = await loadRoleGrantIssuer(tx, invitation.invitedById, now);
          if (!issuer) throw refuseGrant();
          const permissions =
            target.organizationRole || target.permissionOverrides.length
              ? [...(target.organizationRole?.permissions ?? []), ...target.permissionOverrides]
              : undefined;
          if (
            !(await canGrantRole(
              { ...issuer, restaurantInvitation: supportsStaffConsoleInvitations(vertical) },
              {
                id: invitation.userId,
                role: target.role,
                permissions,
              }
            ))
          )
            throw refuseGrant();
        } else {
          // The member FK is also cleared when an issuer is deleted. Only an
          // audit record bound to this token's issuance proves a SCIM confirmation.
          const directoryIssue =
            vertical !== 'PHARMACY' &&
            (await tx.auditLog.findFirst({
              where: {
                organizationId: invitation.organizationId,
                targetId: invitation.userId,
                actorType: 'SYSTEM',
                action: 'scim.user.email',
                outcome: 'SUCCESS',
                AND: [
                  {
                    metadata: {
                      path: ['emailChange', 'invitationBinding'],
                      equals: hashInviteToken(invitation.tokenHash),
                    },
                  },
                  { metadata: { path: ['emailChange', 'to'], equals: target.email } },
                  { metadata: { path: ['emailChange', 'role'], equals: target.role } },
                  {
                    metadata: {
                      path: ['emailChange', 'organizationRoleId'],
                      equals: target.organizationRoleId ?? '',
                    },
                  },
                ],
              },
              select: { id: true },
            }));
          if (!directoryIssue) throw refuseGrant();
        }

        // ATOMIC CLAIM.
        //
        // The read above and this write are separate statements, so two requests
        // presenting the same token could both pass the read and both proceed. A
        // conditional update makes consumption atomic: PostgreSQL serialises the
        // two writers on the row, and the loser matches zero rows and is rejected
        // with the same generic error as any other unusable token.
        //
        // `expiresAt` is re-checked here rather than trusted from the read.
        // Between the two statements the invitation can lapse, and expiry that is
        // only enforced on the read is enforced nowhere that the write can see.
        // Resends rotate the token on this same row, so also require the token
        // validated before hashing; an old request must not consume a new invite.
        const claimed = await tx.invitation.updateMany({
          where: {
            id: invitation.id,
            organizationId: invitation.organizationId,
            tokenHash: invitation.tokenHash,
            invitedById: invitation.invitedById,
            acceptedAt: null,
            expiresAt: { gt: now },
          },
          data: { acceptedAt: now },
        });
        if (claimed.count !== 1) throw invalidInvitation();

        // The invitee must still be awaiting onboarding at the instant we
        // activate them. An administrator may have deactivated the account
        // after the public read above; a conditional write prevents that stale
        // request from undoing the administrator's decision.
        const activate = async () => {
          const activated = await tx.user.updateMany({
            where: {
              id: invitation.userId,
              organizationId: invitation.organizationId,
              status: 'INVITED',
            },
            data: {
              password: hashed,
              status: 'ACTIVE',
              phone: input.phone,
              bio: input.bio ?? undefined,
              ...(input.skills ? { skills: input.skills } : {}),
            },
          });
          if (activated.count !== 1) throw invalidInvitation();
        };

        // DEV-959B: in a pharmacy the invitation is checked again now, as if the inviter were
        // adding the person today; weighty sub-roles need the owner's recorded approval. A
        // refusal rolls the acceptance back and tells the invitee to ask the owner again.
        const scoped = tx as unknown as ScopedDb;
        if (vertical === 'PHARMACY') {
          try {
            await guardPharmacyInvitationAcceptance(
              scoped,
              {
                organizationId: invitation.organizationId,
                userId: invitation.userId,
                invitedById: invitation.invitedById,
                issuedAt: invitation.updatedAt,
                now,
              },
              activate
            );
          } catch (error) {
            if (error instanceof AccessChangeError)
              throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
            throw error;
          }
        } else {
          await activate();
        }

        return { email: invitation.user.email };
      });

      await captureServerEvent(
        'invitation_accepted',
        {
          vertical: invitation.user.organization.vertical,
          organization_id: invitation.organizationId,
        },
        invitation.userId
      );
      return accepted;
    }),
});
