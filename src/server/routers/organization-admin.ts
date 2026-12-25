import { createHash, randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { hash } from 'bcryptjs';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import {
  askFathomAvailability,
  readAskFathomAvailability,
  readProviderReadiness,
  readRoutedAvailabilityFor,
  readAskFathomSettings,
} from '@/lib/ai/ask-fathom-settings';
import { readDeepStrategySettings } from '@/lib/ai/deep-strategy-settings';
import {
  allowedCapabilities,
  assertCanSetRole,
  assertHoldsCapabilities,
} from '@/lib/team/role-grant-authority';
import { passwordSchema } from '@/lib/password-policy';
import { adminPasswordResetData, passwordResetDenial } from '@/lib/auth/admin-password-reset';
import { organizationRolePermissionsSchema, replaceRolePermissions } from '@/lib/organization-role';
import { encryptSecret } from '@/lib/secret-crypto';
import { withPlatformDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { ianaTimezone } from '@/lib/timezone';
import { annotateAudit } from '@/server/audit';
import { guardMemberEdit, isPharmacyContext, verifyMemberEditPin } from '@/server/pharmacy-access';
import { changesPharmacyFinanceRules } from '@/lib/abac/pharmacy-sub-roles';
import {
  guardPharmacyAccessChanges,
  isAccessOwner,
  loadAccessParty,
} from '@/lib/team/pharmacy-access-guard';
import { adminProcedure, assertModuleLicensed, protectedProcedure, router } from '@/server/trpc';
import { hasModule } from '@/lib/entitlements';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { readUploadRegistryReport } from '@/lib/uploads/registry-report';
import { readPharmacyRoleAccess, setPharmacyRoleSubRole } from '@/lib/team/role-sub-role-edit';
import {
  assertCanKeepConvertedBranchAccess,
  keepConvertedBranchAccess,
  listConvertedBranchAccess,
  reportOrganisationWithoutOwner,
} from '@/lib/team/converted-branch-access';
import { readPharmacyMemberAccess } from '@/lib/team/member-access';
import {
  applyPharmacyMemberRoleTemplate,
  readPharmacyMemberTicking,
  refuseSupportSessionPin,
  rethrowAccessChange,
  setPharmacyMemberSubRole,
  verifyAccessPin,
} from '@/lib/team/member-sub-role-edit';

import { organizationPharmacySettingsRouter } from './organization-pharmacy-settings';

const optionalUrl = z
  .union([z.url().max(2_000), z.literal('')])
  .transform((value) => value || null);
const optionalEmail = z
  .union([z.email().max(254), z.literal('')])
  .transform((value) => value.trim().toLowerCase() || null);
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const hostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
const departmentKey = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[A-Z0-9_]+$/, 'Use uppercase letters, numbers, and underscores only.');
const OCCUPIED_SEAT_STATUSES = ['ACTIVE', 'ON_LEAVE', 'INVITED'] as const;

/** DEV-848: SCIM token columns safe to return; `tokenHash` never leaves the server. */
const SCIM_TOKEN_FIELDS = {
  id: true,
  organizationId: true,
  name: true,
  prefix: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

/** DEV-959A/B: sub-roles exist for pharmacies only until the other business types get theirs. */
function assertPharmacySubRoles(ctx: { entitlements: { vertical?: string | null } }) {
  if (ctx.entitlements.vertical !== 'PHARMACY') {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Sub-roles are available for pharmacies only.',
    });
  }
}

function supportSession(ctx: {
  support?: unknown;
  session?: { user?: { isSupportSession?: boolean } } | null;
}): boolean {
  return Boolean(ctx.support || ctx.session?.user?.isSupportSession);
}

function occupiesSeat(status: string): boolean {
  return (OCCUPIED_SEAT_STATUSES as readonly string[]).includes(status);
}

function duplicateMember(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

async function lockOrganizationSeat(
  tx: Prisma.TransactionClient,
  organizationId: string,
  seatLimit: number
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "organizations" WHERE "id" = ${organizationId} FOR UPDATE`;
  const activeSeats = await tx.user.count({
    where: { organizationId, status: { in: [...OCCUPIED_SEAT_STATUSES] } },
  });
  if (activeSeats >= seatLimit) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Seat limit reached (${activeSeats}/${seatLimit}).`,
    });
  }
}

function inputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function organizationId(ctx: { session: { user: { organizationId?: string } } }): string {
  const id = ctx.session.user.organizationId;
  if (!id) throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found.' });
  return id;
}

// Assigning a custom role hands out everything it allows: the assigner must hold
// every capability the role grants, on top of `team:setRole`.
// A pharmacy runs the stricter access guard (guardMemberEdit), which states its own
// reason, so it is left to that guard.
async function assertMayAssignRole(
  ctx: Parameters<typeof isPharmacyContext>[0] & {
    session: { user: Parameters<typeof assertCanSetRole>[0] };
    db: ScopedDb;
  },
  organizationId: string,
  roleId: string
) {
  if (isPharmacyContext(ctx)) return;
  const permissions = await ctx.db.organizationRolePermission.findMany({
    where: { organizationId, organizationRoleId: roleId },
    select: { capability: true, effect: true },
  });
  await assertHoldsCapabilities(ctx.session.user, ctx.db, allowedCapabilities(permissions));
}

export const organizationAdminRouter = router({
  pharmacySettings: organizationPharmacySettingsRouter,
  // Shares POST /api/assistant's availability check: the launcher is enabled only when
  // the company switch is on and the AI provider is configured.
  askFathomSettings: protectedProcedure.input(z.void()).query(async ({ ctx }) => {
    const check = await readAskFathomAvailability(ctx.db, organizationId(ctx));
    if (!check) throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found.' });
    return check.availability;
  }),

  setAskFathomEnabled: adminProcedure
    .input(z.strictObject({ askFathomEnabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      // A custom capability grant must not broaden this company control beyond ADMIN.
      if (ctx.session.user.role !== 'ADMIN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Administrator access is required.' });
      }
      const id = organizationId(ctx);
      const settings = await readAskFathomSettings(ctx.db, id);
      if (!settings) throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found.' });
      const saved = await ctx.db.organization.update({
        where: { id },
        data: { askFathomEnabled: input.askFathomEnabled },
        select: { id: true, askFathomEnabled: true },
      });
      annotateAudit(ctx, {
        targetType: 'Organization',
        targetId: id,
        operation: 'UPDATE',
        description: `${saved.askFathomEnabled ? 'Enabled' : 'Disabled'} company Ask Fathom chat`,
      });
      const provider = await readProviderReadiness();
      return askFathomAvailability(
        {
          organizationId: saved.id,
          askFathomEnabled: saved.askFathomEnabled,
          isDemo: settings.isDemo,
        },
        provider,
        await readRoutedAvailabilityFor(provider)
      );
    }),

  // The pharmacy's opt-in for deep strategy on the deep model. ADMIN only; no UI yet.
  deepStrategySettings: adminProcedure.input(z.void()).query(async ({ ctx }) => {
    if (ctx.session.user.role !== 'ADMIN') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Administrator access is required.' });
    }
    const settings = await readDeepStrategySettings(ctx.db, organizationId(ctx));
    if (!settings) throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found.' });
    return settings;
  }),

  setDeepStrategyEnabled: adminProcedure
    .input(z.strictObject({ aiDeepStrategyEnabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      // A custom capability grant must not broaden this company control beyond ADMIN.
      if (ctx.session.user.role !== 'ADMIN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Administrator access is required.' });
      }
      const id = organizationId(ctx);
      const settings = await readDeepStrategySettings(ctx.db, id);
      if (!settings) throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found.' });
      const saved = await ctx.db.organization.update({
        where: { id },
        data: { aiDeepStrategyEnabled: input.aiDeepStrategyEnabled },
        select: { id: true, aiDeepStrategyEnabled: true },
      });
      annotateAudit(ctx, {
        targetType: 'Organization',
        targetId: id,
        operation: 'UPDATE',
        description: `${saved.aiDeepStrategyEnabled ? 'Enabled' : 'Disabled'} AI deep strategy`,
      });
      // The router caches the opt-in for up to 30 seconds per server.
      return { organizationId: saved.id, aiDeepStrategyEnabled: saved.aiDeepStrategyEnabled };
    }),

  // DEV-837: read-only count of files the download route now refuses
  // (tombstoned bindings, references to unregistered objects), by record type.
  uploadRegistryReport: adminProcedure
    .input(z.void())
    .query(({ ctx }) => readUploadRegistryReport(ctx.db)),

  departments: adminProcedure.query(async ({ ctx }) => {
    const id = organizationId(ctx);
    return ctx.db.organizationDepartment.findMany({
      where: { organizationId: id },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  }),

  roles: adminProcedure.query(async ({ ctx }) => {
    const id = organizationId(ctx);
    return ctx.db.organizationRole.findMany({
      where: { organizationId: id },
      orderBy: { name: 'asc' },
      select: { id: true, key: true, name: true },
    });
  }),

  roleAccess: adminProcedure
    .input(z.strictObject({ roleId: z.string().trim().min(1).max(128) }))
    .query(({ ctx, input }) => {
      assertPharmacySubRoles(ctx);
      return readPharmacyRoleAccess(ctx.db, {
        ...input,
        organizationId: organizationId(ctx),
        actorId: ctx.session.user.id,
        supportSession: supportSession(ctx),
      });
    }),

  setRoleSubRole: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.strictObject({
        roleId: z.string().trim().min(1).max(128),
        subRoleKey: z.string().trim().min(1).max(64),
        ticked: z.boolean(),
        pin: z.string().min(1).max(64).optional(),
      })
    )
    .mutation(({ ctx, input }) => {
      annotateAudit(ctx, {
        skipInput: true,
        targetType: 'OrganizationRole',
        targetId: input.roleId,
      });
      assertPharmacySubRoles(ctx);
      return setPharmacyRoleSubRole(ctx.db, {
        ...input,
        organizationId: organizationId(ctx),
        actorId: ctx.session.user.id,
        supportSession: supportSession(ctx),
      });
    }),

  // DEV-959A: read-only "What this person can do" for the team screen. Same
  // administrator gate as the member list it opens from; nothing is changed.
  memberAccess: adminProcedure
    .input(z.object({ userId: z.string().trim().min(1).max(128) }))
    .query(async ({ ctx, input }) => {
      assertPharmacySubRoles(ctx);
      const access = await readPharmacyMemberAccess(ctx.db, organizationId(ctx), input.userId);
      // DEV-959B: what the viewer may change for this person; every write re-checks.
      const ticking = await readPharmacyMemberTicking(ctx.db, {
        organizationId: organizationId(ctx),
        actorId: ctx.session.user.id,
        targetId: input.userId,
        supportSession: supportSession(ctx),
      });
      return { ...access, ticking };
    }),

  /** OW2: members whose all-branches access came from the administrator conversion; owner only. */
  convertedBranchAccess: adminProcedure.query(async ({ ctx }) => {
    assertPharmacySubRoles(ctx);
    const orgId = organizationId(ctx);
    const review = await listConvertedBranchAccess(ctx.db, {
      organizationId: orgId,
      actorId: ctx.session.user.id,
      supportSession: supportSession(ctx),
    });
    // An organisation with no owner has nobody to review: tell platform support once.
    if (!supportSession(ctx))
      await withPlatformDb((platformDb) =>
        reportOrganisationWithoutOwner(ctx.db, platformDb, orgId)
      ).catch((error: unknown) => {
        // Never swallowed: nobody can review the conversion and support has not been told.
        console.error('[organization-admin] could not report an organisation with no owner', {
          organizationId: orgId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
    return review;
  }),

  /** OW3: the owner keeps a converted administrator's all-branches access; it leaves the review. */
  keepConvertedBranchAccess: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z
        .object({
          userId: z.string().trim().min(1).max(128),
          pin: z.string().min(1).max(64).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      assertPharmacySubRoles(ctx);
      // Giving every-branch reach is as weighty as a weighty sub-role: the owner's fresh PIN, on
      // the same shared verifier, checked in its own transaction before the change and never
      // written to the request audit row.
      annotateAudit(ctx, { skipInput: true, targetType: 'User', targetId: input.userId });
      refuseSupportSessionPin({ supportSession: supportSession(ctx) });
      // OW4: the owner check runs BEFORE the PIN is verified, so a person who is not the owner
      // is refused without touching the owner's PIN attempts or lockout.
      await assertCanKeepConvertedBranchAccess(ctx.db, {
        organizationId: organizationId(ctx),
        actorId: ctx.session.user.id,
      });
      if (
        !(await verifyAccessPin({
          organizationId: organizationId(ctx),
          actorId: ctx.session.user.id,
          pin: input.pin,
          action: 'organizationAdmin.keepConvertedBranchAccess',
        }))
      )
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Enter your own PIN to keep this access.',
        });
      const kept = await ctx.db.$transaction((tx) =>
        keepConvertedBranchAccess(tx as unknown as ScopedDb, {
          organizationId: organizationId(ctx),
          actorId: ctx.session.user.id,
          userId: input.userId,
          supportSession: supportSession(ctx),
        })
      );
      if (!kept)
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'There is no converted access to keep.',
        });
      return { kept: true };
    }),

  /**
   * DEV-959B: tick or untick one sub-role for one pharmacy member. Stored as a personal
   * exception on top of their role; see `member-sub-role-edit.ts` for every rule enforced.
   */
  setMemberSubRole: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z
        .object({
          userId: z.string().trim().min(1).max(128),
          subRoleKey: z.string().trim().min(1).max(64),
          ticked: z.boolean(),
          pin: z.string().min(1).max(64).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      // The PIN never reaches the request audit row; the change writes its own.
      await assertCanSetRole(ctx.session.user, ctx.db, { type: 'User', id: input.userId });
      annotateAudit(ctx, { skipInput: true, targetType: 'User', targetId: input.userId });
      assertPharmacySubRoles(ctx);
      return setPharmacyMemberSubRole(ctx.db, {
        organizationId: organizationId(ctx),
        actorId: ctx.session.user.id,
        targetId: input.userId,
        supportSession: supportSession(ctx),
        subRoleKey: input.subRoleKey,
        ticked: input.ticked,
        pin: input.pin ?? null,
      });
    }),

  /** DEV-959B: start a pharmacy member from a ready-made role, clearing their sub-role ticks. */
  applyMemberRoleTemplate: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z
        .object({
          userId: z.string().trim().min(1).max(128),
          roleKey: z.string().trim().min(1).max(64),
          pin: z.string().min(1).max(64).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      await assertCanSetRole(ctx.session.user, ctx.db, { type: 'User', id: input.userId });
      annotateAudit(ctx, { skipInput: true, targetType: 'User', targetId: input.userId });
      assertPharmacySubRoles(ctx);
      return applyPharmacyMemberRoleTemplate(ctx.db, {
        organizationId: organizationId(ctx),
        actorId: ctx.session.user.id,
        targetId: input.userId,
        supportSession: supportSession(ctx),
        roleKey: input.roleKey,
        pin: input.pin ?? null,
      });
    }),

  upsertDepartment: adminProcedure
    .input(
      z.object({
        id: z.string().optional(),
        key: departmentKey,
        name: z.string().trim().min(2).max(100),
        active: z.boolean().default(true),
        sortOrder: z.number().int().min(0).max(10_000).default(0),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = organizationId(ctx);
      const { id, ...values } = input;
      const existing = id
        ? await ctx.db.organizationDepartment.findFirst({ where: { id, organizationId: tenantId } })
        : null;
      if (id && !existing)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Department not found.' });
      if (existing && existing.key !== values.key) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Department keys cannot be changed.' });
      }
      const saved = existing
        ? await ctx.db.organizationDepartment.update({ where: { id: existing.id }, data: values })
        : await ctx.db.organizationDepartment.create({
            data: { organizationId: tenantId, ...values },
          });
      annotateAudit(ctx, {
        targetType: 'OrganizationDepartment',
        targetId: saved.id,
        targetLabel: saved.name,
        description: `${existing ? 'Updated' : 'Created'} organization department`,
      });
      return saved;
    }),

  removeDepartment: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = organizationId(ctx);
      const department = await ctx.db.organizationDepartment.findFirst({
        where: { id: input.id, organizationId: tenantId },
        include: { _count: { select: { users: true } } },
      });
      if (!department) throw new TRPCError({ code: 'NOT_FOUND', message: 'Department not found.' });
      if (department._count.users > 0) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `Reassign ${department._count.users} member(s) before removing this department.`,
        });
      }
      await ctx.db.organizationDepartment.delete({ where: { id: department.id } });
      annotateAudit(ctx, {
        targetType: 'OrganizationDepartment',
        targetId: department.id,
        targetLabel: department.name,
        description: 'Removed organization department',
      });
      return { success: true };
    }),

  overview: adminProcedure.query(async ({ ctx }) => {
    const id = organizationId(ctx);
    const branding = hasModule(ctx.entitlements, 'branding');
    const domains = hasModule(ctx.entitlements, 'domains');
    const identity = hasModule(ctx.entitlements, 'identity');
    const scim = hasModule(ctx.entitlements, 'scim');
    const organization = await ctx.db.organization.findUnique({
      where: { id },
      select: {
        id: true,
        slug: true,
        legalName: true,
        displayName: true,
        status: true,
        vertical: true,
        deploymentMode: true,
        timezone: true,
        locale: true,
        currency: true,
        primaryContactName: true,
        primaryContactEmail: true,
        invoiceAddress: true,
        taxId: true,
        activatedAt: true,
        packageId: true,
        brand: branding,
        emailSettings: {
          select: {
            id: true,
            provider: true,
            fromName: true,
            fromAddress: true,
            replyTo: true,
            encryptedApiKey: true,
            domainVerifiedAt: true,
            configuration: true,
          },
        },
        domains: domains && { orderBy: [{ isPrimary: 'desc' }, { host: 'asc' }] },
        identityConnections: identity && {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            name: true,
            protocol: true,
            status: true,
            domains: true,
            allowJit: true,
            enforceSso: true,
            lastTestedAt: true,
            lastError: true,
          },
        },
        scimTokens: {
          // An administrator must still be able to retire existing credentials after a downgrade.
          where: scim ? undefined : { revokedAt: null },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            name: true,
            prefix: scim,
            expiresAt: scim,
            lastUsedAt: scim,
            revokedAt: scim,
            createdAt: scim,
          },
        },
        departments: {
          where: { active: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, key: true, name: true },
        },
        roles: {
          orderBy: { name: 'asc' },
          include: {
            permissions: { orderBy: { capability: 'asc' } },
            _count: { select: { users: true } },
          },
        },
        users: {
          orderBy: [{ role: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            status: true,
            title: true,
            department: true,
            organizationRoleId: true,
            lastActiveAt: true,
          },
        },
        usageCounters: { orderBy: { updatedAt: 'desc' }, take: 25 },
      },
    });
    if (!organization) throw new TRPCError({ code: 'NOT_FOUND' });
    // Package catalog rows are control-plane-only under RLS. Use only the
    // package assigned to this session's organization, and expose its name.
    const assignedPackage = organization.packageId
      ? await withPlatformDb((db) =>
          db.platformPackage.findUnique({
            where: { id: organization.packageId! },
            select: { name: true },
          })
        )
      : null;
    const pharmacyBranches =
      organization.vertical === 'PHARMACY'
        ? await ctx.db.pharmacyBranch.findMany({
            where: { organizationId: id, active: true },
            select: { id: true, name: true, code: true },
            orderBy: { name: 'asc' },
          })
        : [];
    return {
      pharmacyBranches,
      organization: {
        ...organization,
        brand: branding ? organization.brand : null,
        domains: domains ? organization.domains : [],
        identityConnections: identity ? organization.identityConnections : [],
        scimTokens: scim ? organization.scimTokens : [],
        revocableScimTokens: scim
          ? []
          : organization.scimTokens.map(({ id, name }) => ({ id, name })),
        package: assignedPackage,
        emailSettings: organization.emailSettings
          ? {
              ...organization.emailSettings,
              encryptedApiKey: Boolean(organization.emailSettings.encryptedApiKey),
            }
          : null,
      },
      entitlements: ctx.entitlements,
    };
  }),

  updateProfile: adminProcedure
    .input(
      z.object({
        displayName: z.string().trim().min(1).max(150),
        // Every screen that shows a workspace time formats in this zone, and
        // Intl throws on one it does not know: the platform's IANA check.
        timezone: ianaTimezone,
        locale: z.string().trim().min(2).max(20),
        primaryContactName: z.string().trim().max(150).nullable(),
        primaryContactEmail: optionalEmail,
        // Printed on client-facing invoices as the seller's address and tax ID.
        invoiceAddress: z.string().trim().max(500).nullish(),
        taxId: z.string().trim().max(100).nullish(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const saved = await ctx.db.organization.update({ where: { id }, data: input });
      annotateAudit(ctx, {
        targetType: 'Organization',
        targetId: id,
        targetLabel: saved.displayName,
        description: 'Updated organization workspace profile',
      });
      return saved;
    }),

  updateBrand: adminProcedure
    .input(
      z.object({
        logoUrl: optionalUrl,
        markUrl: optionalUrl,
        faviconUrl: optionalUrl,
        primaryColor: hexColor,
        accentColor: hexColor,
        supportEmail: optionalEmail,
        fromName: z.string().trim().max(150).nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const saved = await ctx.db.organizationBrand.upsert({
        where: { organizationId: id },
        update: { ...input, updatedById: ctx.session.user.id },
        create: { organizationId: id, ...input, updatedById: ctx.session.user.id },
      });
      annotateAudit(ctx, {
        targetType: 'OrganizationBrand',
        targetId: saved.id,
        description: 'Updated organization brand',
      });
      return saved;
    }),

  updateEmail: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.object({
        provider: z.string().trim().min(2).max(80),
        fromName: z.string().trim().max(150).nullable(),
        fromAddress: optionalEmail,
        replyTo: optionalEmail,
        apiKey: z.string().trim().min(8).max(2_000).optional(),
        configuration: z.record(z.string(), z.unknown()).default({}),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const { apiKey, configuration, ...values } = input;
      const saved = await ctx.db.organizationEmailSettings.upsert({
        where: { organizationId: id },
        update: {
          ...values,
          encryptedApiKey: apiKey ? encryptSecret(apiKey) : undefined,
          configuration: inputJson(configuration),
        },
        create: {
          organizationId: id,
          ...values,
          encryptedApiKey: apiKey ? encryptSecret(apiKey) : null,
          configuration: inputJson(configuration),
        },
      });
      annotateAudit(ctx, {
        targetType: 'OrganizationEmailSettings',
        targetId: saved.id,
        description: 'Updated organization email delivery settings',
        metadata: { provider: saved.provider, credentialUpdated: Boolean(apiKey) },
      });
      return { ...saved, encryptedApiKey: Boolean(saved.encryptedApiKey) };
    }),

  upsertRole: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.object({
        id: z.string().optional(),
        key: z
          .string()
          .trim()
          .min(2)
          .max(80)
          .regex(
            /^[a-z0-9._-]+$/,
            'Use lowercase letters, numbers, dots, underscores, and hyphens only.'
          ),
        name: z.string().trim().min(2).max(150),
        description: z.string().trim().max(500).nullable(),
        permissions: organizationRolePermissionsSchema,
        /** DEV-959B: the editor's PIN, when holders gain or lose a weighty sub-role (pharmacy). */
        pin: z.string().min(1).max(64).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const { id: roleId, permissions, pin, ...values } = input;
      await assertCanSetRole(ctx.session.user, ctx.db, { type: 'User' });
      const pinVerified = await verifyMemberEditPin(ctx, id, pin, 'organizationAdmin.upsertRole');
      const role = await ctx.db.$transaction(async (tx) => {
        // DEV-959B: in a pharmacy, everyone who holds the role passes the access rules.
        if (isPharmacyContext(ctx) && roleId) {
          // Listed only once the guard holds the organisation lock, so nobody can be moved
          // into the role between listing its holders and saving it.
          let holders: string[] = [];
          try {
            const { value } = await guardPharmacyAccessChanges(
              tx as unknown as ScopedDb,
              {
                organizationId: id,
                actor: {
                  kind: 'member',
                  id: ctx.session.user.id,
                  supportSession: Boolean(ctx.support || ctx.session.user.isSupportSession),
                },
                targetIds: async () => {
                  holders = (
                    await tx.user.findMany({
                      where: { organizationId: id, organizationRoleId: roleId },
                      select: { id: true },
                    })
                  ).map((holder) => holder.id);
                  return holders;
                },
                pinVerified,
                mode: 'role',
                action: 'organizationAdmin.upsertRole',
                describe: (name) => `Changed the custom role ${values.name}, held by ${name}`,
              },
              async () => ({ targetIds: holders, value: await saveRole(tx) })
            );
            return value;
          } catch (error) {
            rethrowAccessChange(error);
          }
        }
        return saveRole(tx);
      });
      async function saveRole(tx: Prisma.TransactionClient) {
        // Serialize role replacements for this tenant so concurrent edits cannot
        // interleave their delete/insert sequences.
        await tx.$queryRaw`SELECT "id" FROM "organizations" WHERE "id" = ${id} FOR UPDATE`;
        const existing = roleId
          ? await tx.organizationRole.findFirst({
              where: { id: roleId, organizationId: id },
            })
          : null;
        if (roleId && !existing) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Role not found.' });
        }
        if (existing?.isSystem) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'System roles cannot be modified.' });
        }
        const existingPermissions = existing
          ? await tx.organizationRolePermission.findMany({
              where: { organizationId: id, organizationRoleId: existing.id },
              select: { capability: true, effect: true },
            })
          : [];
        if (isPharmacyContext(ctx)) {
          if (changesPharmacyFinanceRules(existingPermissions, permissions)) {
            const db = tx as unknown as ScopedDb;
            const now = new Date();
            const editor = await loadAccessParty(db, id, ctx.session.user.id, now);
            if (
              ctx.support ||
              ctx.session.user.isSupportSession ||
              !editor ||
              !(await isAccessOwner(db, editor, now))
            ) {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Only the workspace owner can change finance permissions.',
              });
            }
            if (!pinVerified)
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message:
                  'Confirm this change with your authenticator code, or your PIN if your pharmacy uses PIN approvals.',
              });
          }
        }
        // Nobody may add a permission they do not hold themselves.
        const held = new Set(allowedCapabilities(existingPermissions));
        await assertHoldsCapabilities(
          ctx.session.user,
          tx as unknown as ScopedDb,
          allowedCapabilities(permissions).filter((capability) => !held.has(capability))
        );
        const saved = roleId
          ? await tx.organizationRole.update({ where: { id: roleId }, data: values })
          : await tx.organizationRole.create({ data: { organizationId: id, ...values } });
        await replaceRolePermissions(tx, id, saved.id, existingPermissions, permissions);
        return saved;
      }
      annotateAudit(ctx, {
        targetType: 'OrganizationRole',
        targetId: role.id,
        targetLabel: role.name,
        description: `${roleId ? 'Updated' : 'Created'} organization role`,
        metadata: { permissions },
      });
      return role;
    }),

  removeRole: adminProcedure
    .meta(refuseSupportSession)
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const role = await ctx.db.organizationRole.findFirst({
        where: { id: input.id, organizationId: id },
        include: { _count: { select: { users: true } } },
      });
      if (!role) throw new TRPCError({ code: 'NOT_FOUND', message: 'Role not found.' });
      if (role.isSystem) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'System roles cannot be removed.' });
      }
      if (role._count.users > 0) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `Reassign ${role._count.users} member(s) before removing this role.`,
        });
      }
      await ctx.db.organizationRole.delete({ where: { id: role.id } });
      annotateAudit(ctx, {
        targetType: 'OrganizationRole',
        targetId: role.id,
        targetLabel: role.name,
        description: 'Removed organization role',
      });
      return { success: true };
    }),

  updateMember: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.object({
        id: z.string(),
        role: z.enum(['ADMIN', 'HR', 'EMPLOYEE']),
        status: z.enum(['ACTIVE', 'INACTIVE', 'ON_LEAVE', 'INVITED']),
        organizationRoleId: z.string().nullable(),
        title: z.string().trim().min(1).max(150),
        department: departmentKey,
        /** DEV-959B: the editor's PIN, when the change touches a weighty sub-role (pharmacy). */
        pin: z.string().min(1).max(64).optional(),
      })
    )
    // DEV-828: never hand back the whole User row (password verifier, TOTP seed).
    .output(z.object({ id: z.string(), email: z.string() }))
    .mutation(async ({ ctx, input: rawInput }) => {
      // The PIN is redacted from the request audit and kept out of the metadata below.
      const { pin, ...input } = rawInput;
      const id = organizationId(ctx);
      const before = await ctx.db.user.findFirst({
        where: { id: input.id, organizationId: id },
        select: { id: true, status: true, role: true, email: true, organizationRoleId: true },
      });
      if (!before) throw new TRPCError({ code: 'NOT_FOUND', message: 'Member not found.' });
      const department = await ctx.db.organizationDepartment.findFirst({
        where: { organizationId: id, key: input.department, active: true },
        select: { id: true },
      });
      if (!department) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid department.' });
      if (input.organizationRoleId) {
        const role = await ctx.db.organizationRole.findFirst({
          where: { id: input.organizationRoleId, organizationId: id },
          select: { id: true },
        });
        if (!role) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid custom role.' });
      }
      // The edit form always resends the current roles; only an actual grant,
      // change or revoke needs `team:setRole` (same rule as team.adminUpdateMember).
      if (input.role !== before.role || input.organizationRoleId !== before.organizationRoleId) {
        await assertCanSetRole(ctx.session.user, ctx.db, {
          type: 'User',
          id: before.id,
          targetRole: input.role,
        });
        if (input.organizationRoleId && input.organizationRoleId !== before.organizationRoleId) {
          await assertMayAssignRole(ctx, id, input.organizationRoleId);
        }
      }
      if (before.id === ctx.session.user.id && input.status === 'INACTIVE') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'You cannot deactivate yourself.' });
      }
      const pinVerified = await verifyMemberEditPin(ctx, id, pin, 'organizationAdmin.updateMember');
      const saved = await ctx.db.$transaction(async (transaction) =>
        guardMemberEdit(
          ctx,
          transaction as unknown as ScopedDb,
          {
            organizationId: id,
            targetId: input.id,
            pinVerified,
            action: 'organizationAdmin.updateMember',
            describe: (name) => `Changed the role or status of ${name}`,
          },
          async () => {
            const value = await updateMemberRow(transaction);
            return { targetId: value.id, value };
          }
        )
      );
      async function updateMemberRow(tx: Prisma.TransactionClient) {
        // Serialize member edits per organization, then re-read the member under that lock
        // (as team.ts does): the pre-transaction read can be stale by now, so the role gate
        // and the last-admin rules run against what is actually stored.
        await tx.$queryRaw`SELECT "id" FROM "organizations" WHERE "id" = ${id} FOR UPDATE`;
        const member = await tx.user.findFirst({
          where: { id: input.id, organizationId: id },
          select: { id: true, status: true, role: true, email: true, organizationRoleId: true },
        });
        if (!member) throw new TRPCError({ code: 'NOT_FOUND', message: 'Member not found.' });
        if (input.role !== member.role || input.organizationRoleId !== member.organizationRoleId) {
          await assertCanSetRole(ctx.session.user, tx, {
            type: 'User',
            id: member.id,
            targetRole: input.role,
          });
          if (input.organizationRoleId && input.organizationRoleId !== member.organizationRoleId) {
            await assertMayAssignRole(ctx, id, input.organizationRoleId);
          }
        }
        const activating = !occupiesSeat(member.status) && occupiesSeat(input.status);
        const removesActiveAdmin =
          member.role === 'ADMIN' &&
          member.status === 'ACTIVE' &&
          (input.role !== 'ADMIN' || input.status !== 'ACTIVE');

        // Every transition that can remove an active admin runs under the organization
        // lock taken above, so two concurrent demotions cannot both observe the other admin.
        if (removesActiveAdmin) {
          const activeAdmins = await tx.user.count({
            where: { organizationId: id, role: 'ADMIN', status: 'ACTIVE' },
          });
          if (activeAdmins <= 1) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Cannot demote or deactivate the last active admin.',
            });
          }
        } else if (activating) {
          await lockOrganizationSeat(tx, id, ctx.entitlements.seatLimit);
        }
        // A later edit can restore INVITED without issuing a new link. Expire the
        // old one under the same workspace lock used by issuance and acceptance.
        if (member.status === 'INVITED' && input.status !== 'INVITED') {
          await tx.invitation.updateMany({
            where: { organizationId: id, userId: member.id, acceptedAt: null },
            data: { expiresAt: new Date() },
          });
        }
        return tx.user.update({
          where: { id: member.id, organizationId: id },
          data: {
            role: input.role,
            status: input.status,
            organizationRoleId: input.organizationRoleId,
            title: input.title,
            department: input.department,
            tokenVersion:
              member.role !== input.role || member.status !== input.status
                ? { increment: 1 }
                : undefined,
          },
          select: { id: true, email: true },
        });
      }
      annotateAudit(ctx, {
        targetType: 'User',
        targetId: saved.id,
        targetLabel: saved.email,
        description: 'Updated member access and role',
        metadata: { before, after: input },
      });
      return saved;
    }),

  createMember: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.object({
        name: z.string().trim().min(1).max(150),
        email: z
          .email()
          .max(254)
          .transform((value) => value.trim().toLowerCase()),
        password: passwordSchema.min(12).max(256),
        title: z.string().trim().min(1).max(150),
        role: z.enum(['ADMIN', 'HR', 'EMPLOYEE']),
        department: departmentKey,
        organizationRoleId: z.string().nullable().default(null),
        branchIds: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
        /** DEV-959B: the editor's PIN, when the new member gets a weighty sub-role (pharmacy). */
        pin: z.string().min(1).max(64).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      await assertCanSetRole(ctx.session.user, ctx.db, { type: 'User', targetRole: input.role });
      const department = await ctx.db.organizationDepartment.findFirst({
        where: { organizationId: id, key: input.department, active: true },
        select: { id: true },
      });
      if (!department) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid department.' });
      if (input.organizationRoleId) {
        const role = await ctx.db.organizationRole.findFirst({
          where: { id: input.organizationRoleId, organizationId: id },
          select: { id: true },
        });
        if (!role) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid custom role.' });
        await assertMayAssignRole(ctx, id, input.organizationRoleId);
      }
      const existing = await ctx.db.user.findFirst({
        where: { organizationId: id, email: input.email },
        select: { id: true },
      });
      if (existing)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A member with this email already exists in this workspace.',
        });
      const branchIds = [...new Set(input.branchIds)];
      const pinVerified = await verifyMemberEditPin(
        ctx,
        id,
        input.pin,
        'organizationAdmin.createMember'
      );
      const created = await ctx.db.$transaction(async (transaction) =>
        guardMemberEdit(
          ctx,
          transaction as unknown as ScopedDb,
          {
            organizationId: id,
            targetId: null,
            pinVerified,
            action: 'organizationAdmin.createMember',
            describe: (name) => `Added ${name} with their role`,
          },
          async () => {
            const value = await createMemberRow(transaction);
            return { targetId: value.id, value };
          }
        )
      );
      async function createMemberRow(tx: Prisma.TransactionClient) {
        await lockOrganizationSeat(tx, id, ctx.entitlements.seatLimit);
        if (branchIds.length > 0) {
          const branches = await tx.pharmacyBranch.findMany({
            where: { organizationId: id, id: { in: branchIds }, active: true },
            select: { id: true },
          });
          if (branches.length !== branchIds.length) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Choose an active pharmacy branch.',
            });
          }
        }
        let member;
        try {
          member = await tx.user.create({
            data: {
              organizationId: id,
              name: input.name,
              email: input.email,
              password: await hash(input.password, 12),
              passwordChangedAt: null,
              mustChangePassword: true,
              role: input.role,
              department: input.department,
              title: input.title,
              organizationRoleId: input.organizationRoleId,
              status: 'ACTIVE',
            },
            select: { id: true, email: true, name: true },
          });
        } catch (error) {
          if (duplicateMember(error)) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'A member with this email already exists in this workspace.',
            });
          }
          throw error;
        }
        if (branchIds.length > 0) {
          await tx.pharmacyBranchAssignment.createMany({
            data: branchIds.map((branchId) => ({
              organizationId: id,
              branchId,
              userId: member.id,
              active: true,
            })),
          });
        }
        return member;
      }
      annotateAudit(ctx, {
        targetType: 'User',
        targetId: created.id,
        targetLabel: created.email,
        operation: 'CREATE',
        description: 'Added a workspace member',
        metadata: { role: input.role, department: input.department },
      });
      return created;
    }),

  resetMemberPassword: adminProcedure
    .meta(refuseSupportSession)
    .input(z.object({ id: z.string(), password: passwordSchema.min(12).max(256) }))
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const user = await ctx.db.user.findFirst({
        where: { id: input.id, organizationId: id },
        select: { id: true, email: true },
      });
      if (!user) throw new TRPCError({ code: 'NOT_FOUND', message: 'Member not found.' });
      const denial = await passwordResetDenial(ctx.db, {
        actorId: ctx.session.user.id,
        targetId: user.id,
      });
      if (denial) throw new TRPCError({ code: 'FORBIDDEN', message: denial });
      await ctx.db.user.update({
        where: { id: user.id },
        data: adminPasswordResetData(await hash(input.password, 12)),
      });
      annotateAudit(ctx, {
        targetType: 'User',
        targetId: user.id,
        targetLabel: user.email,
        description: 'Reset member password and revoked existing sessions',
      });
      return { success: true };
    }),

  addDomain: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.object({ host: hostname, kind: z.string().trim().min(2).max(30), isPrimary: z.boolean() })
    )
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      if (input.isPrimary) {
        await ctx.db.organizationDomain.updateMany({
          where: { organizationId: id },
          data: { isPrimary: false },
        });
      }
      const domain = await ctx.db.organizationDomain.create({
        data: {
          organizationId: id,
          ...input,
          verificationToken: randomBytes(24).toString('base64url'),
        },
      });
      await withPlatformDb((db) =>
        db.platformJob.create({
          data: {
            organizationId: id,
            type: 'CONFIGURE_DOMAIN',
            requestedById: ctx.session.user.id,
            payload: { domainId: domain.id, host: domain.host, requestedByTenant: true },
          },
        })
      );
      annotateAudit(ctx, {
        targetType: 'OrganizationDomain',
        targetId: domain.id,
        targetLabel: domain.host,
        description: 'Added organization domain and queued verification',
      });
      return domain;
    }),

  retryDomain: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const domain = await ctx.db.organizationDomain.findFirst({
        where: { id: input.id, organizationId: id },
      });
      if (!domain) throw new TRPCError({ code: 'NOT_FOUND', message: 'Domain not found.' });
      await ctx.db.organizationDomain.update({
        where: { id: domain.id },
        data: { verificationStatus: 'PENDING', failureReason: null },
      });
      const job = await withPlatformDb((db) =>
        db.platformJob.create({
          data: {
            organizationId: id,
            type: 'CONFIGURE_DOMAIN',
            requestedById: ctx.session.user.id,
            payload: { domainId: domain.id, host: domain.host, requestedByTenant: true },
          },
        })
      );
      return { jobId: job.id };
    }),

  createScimToken: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.object({
        name: z.string().trim().min(2).max(150),
        expiresAt: z.date().nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      assertModuleLicensed(ctx, 'scim');
      const token = `scim_${randomBytes(32).toString('base64url')}`;
      const saved = await ctx.db.organizationScimToken.create({
        data: {
          organizationId: id,
          name: input.name,
          prefix: token.slice(0, 16),
          tokenHash: createHash('sha256').update(token).digest('hex'),
          expiresAt: input.expiresAt,
        },
        select: SCIM_TOKEN_FIELDS,
      });
      annotateAudit(ctx, {
        targetType: 'OrganizationScimToken',
        targetId: saved.id,
        targetLabel: saved.name,
        description: 'Created SCIM provisioning token',
        metadata: { prefix: saved.prefix, expiresAt: saved.expiresAt },
      });
      return { ...saved, token };
    }),

  scheduleScimRetirement: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z.strictObject({
        id: z.string().min(1),
        replacementId: z.string().min(1),
        overlapEndsAt: z.date(),
        replacementVerified: z.literal(true),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = organizationId(ctx);
      assertModuleLicensed(ctx, 'scim');
      if (input.id === input.replacementId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Choose a different replacement credential.',
        });
      }
      // Serialize competing cutovers and revocations. Both credentials belong to this
      // tenant, and every caller takes their row locks in the same order.
      const rows = await ctx.db.$queryRaw<
        Array<{
          id: string;
          expiresAt: Date | null;
          lastUsedAt: Date | null;
          revokedAt: Date | null;
        }>
      >`SELECT id, "expiresAt", "lastUsedAt", "revokedAt" FROM organization_scim_tokens
          WHERE "organizationId" = ${tenantId} AND id IN (${input.id}, ${input.replacementId})
          ORDER BY id FOR UPDATE`;
      const old = rows.find((row) => row.id === input.id);
      const replacement = rows.find((row) => row.id === input.replacementId);
      if (!old || !replacement) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'SCIM credential not found.' });
      }
      if (
        old.revokedAt ||
        input.overlapEndsAt <= new Date() ||
        (old.expiresAt && old.expiresAt < input.overlapEndsAt)
      ) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Choose a future cutoff within the current credential lifetime.',
        });
      }
      if (
        !replacement.lastUsedAt ||
        replacement.revokedAt ||
        !replacement.expiresAt ||
        replacement.expiresAt <= input.overlapEndsAt
      ) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Verify an expiring replacement that stays active beyond the cutoff.',
        });
      }
      const saved = await ctx.db.organizationScimToken.update({
        where: { id: old.id },
        data: { expiresAt: input.overlapEndsAt },
        select: SCIM_TOKEN_FIELDS,
      });
      annotateAudit(ctx, {
        operation: 'UPDATE',
        targetType: 'OrganizationScimToken',
        targetId: old.id,
        description: 'Scheduled SCIM credential retirement after verifying the replacement',
        metadata: {
          replacementId: replacement.id,
          overlapEndsAt: input.overlapEndsAt.toISOString(),
        },
      });
      return saved;
    }),

  revokeScimToken: adminProcedure
    .meta(refuseSupportSession)
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const id = organizationId(ctx);
      const token = await ctx.db.organizationScimToken.findFirst({
        where: { id: input.id, organizationId: id },
        select: { id: true },
      });
      if (!token) throw new TRPCError({ code: 'NOT_FOUND', message: 'Token not found.' });
      const saved = await ctx.db.organizationScimToken.update({
        where: { id: token.id },
        data: { revokedAt: new Date() },
        select: SCIM_TOKEN_FIELDS,
      });
      annotateAudit(ctx, {
        targetType: 'OrganizationScimToken',
        targetId: saved.id,
        targetLabel: saved.name,
        description: 'Revoked SCIM provisioning token',
      });
      return hasModule(ctx.entitlements, 'scim')
        ? saved
        : { id: saved.id, name: saved.name, revokedAt: saved.revokedAt };
    }),
});
