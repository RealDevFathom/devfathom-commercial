import { hashInviteToken } from '@/lib/invite-token';
import { lockOrganizationSeat } from '@/lib/organization-seat';
import { z } from 'zod';
import {
  recordScimEvent,
  requestBaseUrl,
  SCIM_PATCH_SCHEMA,
  scimAccessChange,
  scimError,
  scimJson,
  scimRole,
  scimUser,
  withScimAuth,
} from '@/lib/scim';
import { emailSchema, normalizeEmail } from '@/lib/email-address';
import {
  applyMemberEmailChangeEffects,
  directoryEmailChangeDenial,
  sendMemberEmailChangeNotices,
  type MemberEmailChange,
} from '@/lib/auth/member-email-change';
import { isPharmacyOrganization } from '@/lib/team/pharmacy-access-guard';

const USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

type ScimRouteContext = Parameters<Parameters<typeof withScimAuth>[1]>[0];

/**
 * DEV-974: a SCIM `userName` is the member's sign-in email. A directory may not
 * re-address an owner or administrator; for anyone else the change cancels pending
 * reset links and must be confirmed from the new address (see member-email-change).
 */
async function guardDirectoryEmailChange(ctx: ScimRouteContext, id: string, status: string) {
  const denial = await directoryEmailChangeDenial(ctx.db, id);
  if (denial) return scimError(403, denial, 'mutability');
  // A changed email is confirmed through an invitation, and in a pharmacy an invitation can
  // only be accepted when a member issued it (DEV-959B). A directory has no member behind
  // it, so it would leave the person unable to confirm: refuse instead of stranding them.
  if (
    EMAIL_CONFIRMING_STATUSES.has(status) &&
    (await isPharmacyOrganization(ctx.db, ctx.organizationId))
  ) {
    return scimError(403, PHARMACY_DIRECTORY_EMAIL_REFUSAL, 'mutability');
  }
  return null;
}

const EMAIL_CONFIRMING_STATUSES = new Set(['ACTIVE', 'ON_LEAVE', 'INVITED']);
const PHARMACY_DIRECTORY_EMAIL_REFUSAL =
  "In a pharmacy, a member's sign-in email is changed on the team screen, not by the directory.";

async function finishDirectoryEmailChange(
  ctx: ScimRouteContext,
  user: { id: string; name: string; email: string; status: string },
  from: string
): Promise<MemberEmailChange> {
  const change = await applyMemberEmailChangeEffects(ctx.db, {
    userId: user.id,
    name: user.name,
    from,
    to: user.email,
    status: user.status,
    selfChange: false,
    changedById: null,
  });
  const confirmation =
    change.confirmationToken &&
    (await ctx.db.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { role: true, organizationRoleId: true },
    }));
  // Who (the SCIM token), for whom, old and new address; in the request's transaction.
  await ctx.db.auditLog.create({
    data: {
      organizationId: ctx.organizationId,
      actorType: 'SYSTEM',
      actorName: 'SCIM directory',
      source: 'SYSTEM',
      category: 'TEAM',
      operation: 'UPDATE',
      action: 'scim.user.email',
      description: `Directory changed the sign-in email of ${user.name}`,
      targetType: 'User',
      targetId: user.id,
      targetLabel: user.name,
      outcome: 'SUCCESS',
      changes: { email: { before: from, after: user.email } },
      metadata: {
        emailChange: {
          ...emailChangeAudit(ctx, change),
          ...(change.confirmationToken && confirmation
            ? {
                invitationBinding: hashInviteToken(hashInviteToken(change.confirmationToken)),
                role: confirmation.role,
                organizationRoleId: confirmation.organizationRoleId ?? '',
              }
            : {}),
        },
      },
    },
  });
  return change;
}

const replaceSchema = z.object({
  // D10: normalized at the schema layer — see the create route.
  userName: emailSchema,
  displayName: z.string().trim().min(1).max(200).optional(),
  name: z.object({ formatted: z.string().trim().min(1).max(200).optional() }).optional(),
  active: z.boolean().default(true),
  roles: z.array(z.object({ value: z.string() })).optional(),
});

const patchSchema = z.object({
  schemas: z.array(z.string()).refine((schemas) => schemas.includes(SCIM_PATCH_SCHEMA)),
  Operations: z
    .array(
      z.object({
        op: z
          .enum(['add', 'replace', 'remove'])
          .or(z.string().transform((value) => value.toLowerCase() as 'add')),
        path: z.string().optional(),
        value: z.unknown().optional(),
      })
    )
    .min(1)
    .max(50),
});

/** Who (the SCIM token), for whom, old and new address — recorded on the SCIM event. */
function emailChangeAudit(ctx: ScimRouteContext, change: MemberEmailChange) {
  return {
    changedBy: { scimTokenId: ctx.tokenId },
    userId: change.userId,
    from: change.from,
    to: change.to,
    confirmationRequired: change.confirmationToken !== null,
    pendingResetsCancelled: true,
  };
}

async function loadUser(ctx: Parameters<Parameters<typeof withScimAuth>[1]>[0], id: string) {
  return ctx.db.user.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      status: true,
      createdAt: true,
      updatedAt: true,
    },
  });
}

export async function GET(request: Request, route: { params: Promise<{ id: string }> }) {
  return withScimAuth(request, async (ctx) => {
    const { id } = await route.params;
    const user = await loadUser(ctx, id);
    if (!user) return scimError(404, 'User not found.');
    const body = scimUser(user, requestBaseUrl(request));
    return scimJson(body, 200, { ETag: body.meta.version });
  });
}

export async function PUT(request: Request, route: { params: Promise<{ id: string }> }) {
  return withScimAuth(request, async (ctx) => {
    try {
      const { id } = await route.params;
      const input = replaceSchema.parse(await request.json());
      const current = await loadUser(ctx, id);
      if (!current) return scimError(404, 'User not found.');
      // D10/D20: a replace may move a user onto an address another member
      // already holds. Guard explicitly so the directory sees SCIM `uniqueness`
      // instead of a raw constraint violation.
      const email = normalizeEmail(input.userName);
      const clash = await ctx.db.user.findFirst({
        where: { email, id: { not: id } },
        select: { id: true },
      });
      if (clash) return scimError(409, 'A user with this userName already exists.', 'uniqueness');
      const changingEmail = email !== current.email;
      if (changingEmail) {
        const refused = await guardDirectoryEmailChange(ctx, id, current.status);
        if (refused) return refused;
      }
      let emailChange: MemberEmailChange | null = null;
      let user = await scimAccessChange(ctx, [id], 'scim.replaceUser', async () => {
        if (input.active)
          await lockOrganizationSeat(ctx.db, ctx.organizationId, ctx.entitlements.seatLimit, id);
        const written = await ctx.db.user.update({
          where: { id },
          data: {
            email,
            name: input.displayName ?? input.name?.formatted ?? current.name,
            role: scimRole(input.roles?.[0]?.value ?? current.role),
            status: input.active ? 'ACTIVE' : 'INACTIVE',
            tokenVersion: !input.active ? { increment: 1 } : undefined,
          },
          select: USER_SELECT,
        });
        if (changingEmail)
          emailChange = await finishDirectoryEmailChange(ctx, written, current.email);
        return { targetIds: [id], value: written };
      });
      if (emailChange) {
        user = await ctx.db.user.findUniqueOrThrow({ where: { id }, select: USER_SELECT });
      }
      await recordScimEvent(ctx, request, {
        operation: 'REPLACE',
        resourceType: 'User',
        status: 'SUCCEEDED',
        payload: {
          userId: user.id,
          ...(emailChange ? { emailChange: emailChangeAudit(ctx, emailChange) } : {}),
        },
      });
      if (emailChange) await sendMemberEmailChangeNotices(emailChange, null);
      const body = scimUser(user, requestBaseUrl(request));
      return scimJson(body, 200, { ETag: body.meta.version });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return scimError(400, error.issues[0]?.message ?? 'Invalid SCIM user.', 'invalidValue');
      }
      throw error;
    }
  });
}

export async function PATCH(request: Request, route: { params: Promise<{ id: string }> }) {
  return withScimAuth(request, async (ctx) => {
    try {
      const { id } = await route.params;
      const input = patchSchema.parse(await request.json());
      const current = await loadUser(ctx, id);
      if (!current) return scimError(404, 'User not found.');
      const data: {
        name?: string;
        email?: string;
        role?: 'ADMIN' | 'EMPLOYEE' | 'HR';
        status?: 'ACTIVE' | 'INACTIVE';
        tokenVersion?: { increment: number };
      } = {};
      for (const operation of input.Operations) {
        const path = operation.path?.toLowerCase();
        if (path === 'active') {
          const active = Boolean(operation.value);
          data.status = active ? 'ACTIVE' : 'INACTIVE';
          if (!active) data.tokenVersion = { increment: 1 };
        } else if (path === 'displayname' || path === 'name.formatted') {
          if (typeof operation.value === 'string') data.name = operation.value.slice(0, 200);
        } else if (path === 'username') {
          if (typeof operation.value === 'string') {
            data.email = z.email().parse(operation.value).toLowerCase();
          }
        } else if (path === 'roles' || path === 'roles[primary eq true].value') {
          const value = Array.isArray(operation.value)
            ? (operation.value[0] as { value?: unknown } | undefined)?.value
            : operation.value;
          data.role = scimRole(
            typeof value === 'object' && value ? (value as { value?: unknown }).value : value
          );
        } else {
          return scimError(400, `Unsupported PATCH path: ${operation.path}`, 'invalidPath');
        }
      }
      const changingEmail = data.email !== undefined && data.email !== current.email;
      if (changingEmail) {
        const refused = await guardDirectoryEmailChange(ctx, id, current.status);
        if (refused) return refused;
        const clash = await ctx.db.user.findFirst({
          where: { email: data.email, id: { not: id } },
          select: { id: true },
        });
        if (clash) {
          return scimError(409, 'A user with this userName already exists.', 'uniqueness');
        }
      }
      let emailChange: MemberEmailChange | null = null;
      let user = await scimAccessChange(ctx, [id], 'scim.patchUser', async () => {
        if (data.status === 'ACTIVE')
          await lockOrganizationSeat(ctx.db, ctx.organizationId, ctx.entitlements.seatLimit, id);
        const written = await ctx.db.user.update({ where: { id }, data, select: USER_SELECT });
        if (changingEmail)
          emailChange = await finishDirectoryEmailChange(ctx, written, current.email);
        return { targetIds: [id], value: written };
      });
      if (emailChange) {
        user = await ctx.db.user.findUniqueOrThrow({ where: { id }, select: USER_SELECT });
      }
      await recordScimEvent(ctx, request, {
        operation: 'PATCH',
        resourceType: 'User',
        status: 'SUCCEEDED',
        payload: {
          userId: user.id,
          paths: input.Operations.map((item) => item.path),
          ...(emailChange ? { emailChange: emailChangeAudit(ctx, emailChange) } : {}),
        },
      });
      if (emailChange) await sendMemberEmailChangeNotices(emailChange, null);
      const body = scimUser(user, requestBaseUrl(request));
      return scimJson(body, 200, { ETag: body.meta.version });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return scimError(400, error.issues[0]?.message ?? 'Invalid SCIM patch.', 'invalidValue');
      }
      throw error;
    }
  });
}

export async function DELETE(request: Request, route: { params: Promise<{ id: string }> }) {
  return withScimAuth(request, async (ctx) => {
    const { id } = await route.params;
    const user = await loadUser(ctx, id);
    if (!user) return scimError(404, 'User not found.');
    await scimAccessChange(ctx, [id], 'scim.deactivateUser', async () => ({
      targetIds: [id],
      value: await ctx.db.user.update({
        where: { id },
        data: { status: 'INACTIVE', tokenVersion: { increment: 1 } },
        select: { id: true },
      }),
    }));
    await recordScimEvent(ctx, request, {
      operation: 'DELETE',
      resourceType: 'User',
      status: 'SUCCEEDED',
      payload: { userId: id },
    });
    return new Response(null, { status: 204 });
  });
}
