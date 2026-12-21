import { counterLabel } from '@/lib/pharmacy/counter-label';
import 'server-only';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { adminProcedure, router, type TRPCContext } from '@/server/trpc';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { hasModule } from '@/lib/entitlements';
import { annotateAudit } from '@/server/audit';
import { requireDrawerManagerAccess } from '@/server/routers/pharmacy-sales';
import {
  authenticateRefundPin,
  actorMayRefund,
  refundApprovalAudit,
} from '@/lib/pharmacy/refund-authorization';
import {
  lockOpenPharmacyDrawer,
  assertDrawerOperator,
  requireCurrentPharmacyBusinessDate,
} from '@/lib/pharmacy/settlement';
import {
  prepaidTierSettings,
  prepaidSettings,
  publishPrepaidSettings,
  prepaidPin,
  PrepaidError,
  PREPAID_PIN_STALE,
  setPrepaidPin,
} from '@/lib/pharmacy/prepaid-tiers';
import { recordPrepaidCash } from '@/lib/pharmacy/prepaid-cash';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { actorIsPharmacyOwner } from '@/lib/pharmacy/procurement-access';

export const PREPAID_OWNER_ONLY = 'Only the owner can manage prepaid tiers and balances.';

/**
 * DEV-863: tiers, upfront payments, prepaid refunds and PIN resets belong to the owner.
 * `adminProcedure` checks a grantable capability, and a session ADMIN can be a non-owner
 * (the `owner-operator` bundle), so the actor must be the live organization owner: the system
 * Owner role or an all-capability ADMIN, with no DENY. Checked before any read or money work.
 */
async function scopeFor(ctx: TRPCContext) {
  const user = ctx.session!.user;
  if (
    !user.organizationId ||
    user.organizationId !== ctx.entitlements.organizationId ||
    !hasModule(ctx.entitlements, 'pharmacy-crm')
  )
    throw new TRPCError({ code: 'FORBIDDEN' });
  if (
    user.role !== 'ADMIN' ||
    !(await actorIsPharmacyOwner(ctx.db as ScopedDb, user.organizationId, user.id))
  )
    throw new TRPCError({ code: 'FORBIDDEN', message: PREPAID_OWNER_ONLY });
  return { organizationId: user.organizationId, actorId: user.id };
}
export const prepaidMovementInput = z
  .object({
    branchId: z.string().min(1),
    customerId: z.string().min(1),
    deviceId: z.string().trim().min(1).max(128),
    amountMinor: z.number().int().positive().max(2_000_000_000),
    idempotencyKey: z.string().min(8).max(128),
    kind: z.enum(['PAYMENT', 'REFUND']),
    /** The owner's own staff PIN, re-entered for every refund. */
    pin: z
      .string()
      .regex(/^\d{4,8}$/)
      .optional(),
    /** PAYMENT only: the spend PIN the customer chooses; required on their first payment. */
    customerPin: prepaidPin.optional(),
    /** R3.9: with a new customer PIN, the PIN version the payment form was opened on. */
    expectedPinVersion: z.number().int().min(0).optional(),
  })
  .strict()
  .refine(
    (input) => (input.customerPin === undefined) === (input.expectedPinVersion === undefined),
    {
      message: 'A new customer PIN names the PIN version the form was opened on.',
    }
  );
/** R3.6: the settings version the owner's form was opened on; 0 when none existed. */
export const prepaidSettingsSaveInput = prepaidTierSettings
  .extend({ expectedVersion: z.number().int().min(0) })
  .strict();
export const prepaidPinInput = z
  .object({
    customerId: z.string().min(1),
    customerPin: prepaidPin,
    /** R3.9: the customer's PIN version the reset form was opened on. */
    expectedPinVersion: z.number().int().min(0),
  })
  .strict();
export const pharmacyPrepaidRouter = router({
  overview: adminProcedure
    .input(z.object({ customerId: z.string().optional() }))
    .query(async ({ ctx, input }) => {
      const scope = await scopeFor(ctx);
      const [versions, liability, customers, branches] = await Promise.all([
        prepaidSettings(ctx.db, scope.organizationId),
        ctx.db.pharmacyPrepaidAccount.aggregate({
          where: { organizationId: scope.organizationId },
          _sum: { balanceMinor: true },
        }),
        ctx.db.pharmacyCustomer.findMany({
          where: {
            organizationId: scope.organizationId,
            active: true,
            ...(input.customerId ? { id: input.customerId } : {}),
          },
          select: {
            id: true,
            displayName: true,
            // Never the PIN hash: the console only learns whether a PIN is set.
            prepaidAccount: {
              select: {
                balanceMinor: true,
                refundableMinor: true,
                tierName: true,
                spendPinHash: true,
                pinVersion: true,
              },
            },
          },
          orderBy: { displayName: 'asc' },
          take: 50,
        }),
        ctx.db.pharmacyBranch.findMany({
          where: { organizationId: scope.organizationId, active: true },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
      ]);
      const openDrawers = await ctx.db.pharmacyDrawerSession.findMany({
        where: { organizationId: scope.organizationId, status: 'OPEN' },
        select: { branchId: true, deviceId: true, businessDate: true },
        orderBy: { openedAt: 'desc' },
      });
      const devices = await ctx.db.pharmacyRegisteredDevice.findMany({
        where: {
          organizationId: scope.organizationId,
          id: { in: openDrawers.map((d) => d.deviceId) },
        },
        select: { id: true, name: true },
      });
      const drawers = openDrawers.map((d) => ({
        ...d,
        label:
          counterLabel(d.deviceId, devices.find((device) => device.id === d.deviceId)?.name) ??
          'Counter',
      }));
      const entries = input.customerId
        ? await ctx.db.pharmacyPrepaidEntry.findMany({
            where: {
              organizationId: scope.organizationId,
              account: { customerId: input.customerId },
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
          })
        : [];
      return {
        versions,
        drawers,
        liabilityMinor: liability._sum.balanceMinor ?? 0,
        customers: customers.map(({ prepaidAccount, ...customer }) => ({
          ...customer,
          prepaidAccount: prepaidAccount && {
            balanceMinor: prepaidAccount.balanceMinor,
            refundableMinor: prepaidAccount.refundableMinor,
            tierName: prepaidAccount.tierName,
            pinSet: !!prepaidAccount.spendPinHash,
            pinVersion: prepaidAccount.pinVersion,
          },
        })),
        branches,
        entries,
      };
    }),
  save: adminProcedure.input(prepaidSettingsSaveInput).mutation(async ({ ctx, input }) => {
    const scope = await scopeFor(ctx);
    const { expectedVersion, ...settings } = input;
    const version = await ctx.db
      .$transaction((tx) =>
        publishPrepaidSettings(tx as ScopedDb, scope, settings, expectedVersion)
      )
      .catch((error: unknown) => {
        // A stale form is refused with a plain message; the newer settings stay.
        if (error instanceof PrepaidError)
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        throw error;
      });
    annotateAudit(ctx, {
      category: 'PHARMACY',
      operation: 'CREATE',
      action: 'pharmacy.prepaid.settings',
      targetType: 'PharmacyPrepaidTierVersion',
      targetId: version.id,
      metadata: { version: version.version },
    });
    return version;
  }),
  setPin: adminProcedure
    .meta(refuseSupportSession)
    .input(prepaidPinInput)
    .mutation(async ({ ctx, input }) => {
      const scope = await scopeFor(ctx);
      try {
        const result = await ctx.db.$transaction((tx) =>
          setPrepaidPin(tx as ScopedDb, scope, {
            customerId: input.customerId,
            pin: input.customerPin,
            expectedPinVersion: input.expectedPinVersion,
          })
        );
        annotateAudit(ctx, {
          category: 'PHARMACY',
          operation: 'UPDATE',
          action: 'pharmacy.prepaid.pinSet',
          targetType: 'PharmacyCustomer',
          targetId: input.customerId,
        });
        return result;
      } catch (error) {
        if (error instanceof PrepaidError)
          throw new TRPCError({
            // A reset from a stale form is refused with a plain message; the newer PIN stays.
            code: error.message === PREPAID_PIN_STALE ? 'CONFLICT' : 'BAD_REQUEST',
            message: error.message,
          });
        throw error;
      }
    }),
  move: adminProcedure.input(prepaidMovementInput).mutation(async ({ ctx, input }) => {
    const owner = await scopeFor(ctx);
    const scope = await requireDrawerManagerAccess(ctx, input.branchId);
    if (scope.organizationId !== owner.organizationId || scope.actorId !== owner.actorId)
      throw new TRPCError({ code: 'FORBIDDEN', message: PREPAID_OWNER_ONLY });
    if (input.kind === 'REFUND' && input.customerPin !== undefined)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'A refund does not set a PIN.' });
    let refundApproval: ReturnType<typeof refundApprovalAudit> | undefined;
    if (input.kind === 'REFUND') {
      if (!(await actorMayRefund(ctx.db, ctx.session!.user)))
        throw new TRPCError({ code: 'FORBIDDEN' });
      const verified = await authenticateRefundPin({
        ...scope,
        pin: input.pin ?? '',
        action: 'pharmacy.prepaid.refund',
      });
      if ('blocked' in verified)
        throw new TRPCError({ code: 'FORBIDDEN', message: verified.blocked });
      // DEV-32: the approver, approval time and self-approval, taken when the PIN is accepted.
      refundApproval = refundApprovalAudit({
        initiatedById: scope.actorId,
        approverId: scope.actorId,
        pin: verified,
      });
    }
    try {
      const entry = await ctx.db.$transaction(async (tx) => {
        const db = tx as ScopedDb;
        const drawer = await lockOpenPharmacyDrawer(db, scope, input.deviceId);
        await requireCurrentPharmacyBusinessDate(db, scope, drawer.businessDate);
        assertDrawerOperator(drawer, scope, { kind: 'COUNTER', actorIsManager: true });
        const movement = {
          customerId: input.customerId,
          kind: input.kind,
          amountMinor: input.amountMinor,
          idempotencyKey: input.idempotencyKey,
        };
        // The input refinement guarantees a new PIN always comes with its PIN version.
        return recordPrepaidCash(
          db,
          scope,
          drawer,
          input.customerPin !== undefined && input.expectedPinVersion !== undefined
            ? {
                ...movement,
                customerPin: input.customerPin,
                expectedPinVersion: input.expectedPinVersion,
              }
            : movement
        );
      });
      annotateAudit(ctx, {
        category: 'PHARMACY',
        operation: 'CREATE',
        action: 'pharmacy.prepaid.move',
        targetType: 'PharmacyPrepaidEntry',
        targetId: entry.id,
        metadata: {
          kind: input.kind,
          ...refundApproval,
        },
      });
      return entry;
    } catch (error) {
      if (error instanceof PrepaidError)
        throw new TRPCError({ code: 'BAD_REQUEST', message: error.message, cause: error });
      throw error;
    }
  }),
});
