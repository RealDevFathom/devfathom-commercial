import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { can, subjectFromSession } from '@/lib/abac';
import {
  cancelMyCustomerOrder,
  completeCustomerOrder,
  eligibleOrderRunners,
  listMyCustomerOrders,
  listStaffCustomerOrders,
  listStorefrontCatalog,
  PharmacyCustomerOrderError,
  placeCustomerOrder,
  startCustomerOrderCheckout,
  transitionCustomerOrder,
} from '@/lib/pharmacy/customer-ordering';
import {
  deliveryCommandInput,
  orderWitnessInput,
  recordDeliveryCommand,
  PharmacyDeliveryError,
} from '@/lib/pharmacy/customer-delivery';
import {
  confirmPortalKhataPayment,
  decidePortalRequest,
  listPortalQueue,
  mintPortalLink,
  PharmacyPortalError,
  type PortalRequestKind,
} from '@/lib/pharmacy/customer-portal';
import { ORDERING_REACH, reachesAllBranches } from '@/lib/pharmacy/branch-admission';
import { actorManagesBranchDrawers } from '@/lib/pharmacy/counter-capability';
import { counterCustomerPhoneFilters } from '@/lib/pharmacy/counter-customer-phone';
import { portalWhatsAppReady, readPortalWhatsAppConfig } from '@/lib/pharmacy/portal-delivery';
import { FamilyKhataError } from '@/lib/pharmacy/family-khata';
import { BranchOperationDeniedError } from '@/lib/pharmacy/regulatory';
import { PharmacySettlementError } from '@/lib/pharmacy/settlement';
import { MAX_DELIVERY_DISTANCE_METERS } from '@/lib/pharmacy/delivery-radius-profitability';
import { MAX_PRESCRIPTION_REASON_LENGTH } from '@/lib/pharmacy/order-prescription';
import {
  decideShopRequest,
  listShopRequests,
  mayReviewShopPrescription,
  readShopPrescription,
} from '@/lib/pharmacy/store/acceptance/requests';
import { shopDispenseOptions, shopDispenseSchema } from '@/lib/pharmacy/store/acceptance/dispense';
import { ControlledRestorationDenied } from '@/lib/pharmacy/controlled-restoration-authorization';
import { PharmacyRxReferenceError } from '@/lib/pharmacy/rx-prescription-reference';
import { PharmacyRxSaleDenied } from '@/lib/pharmacy/rx-sale-gate';
import {
  approveRefillCycle,
  cancelRefillSubscription,
  createRefillSubscription,
  listDueRefillSubscriptionIds,
  listRefillCyclePharmacists,
  listRefillCyclePrescriptionCandidates,
  listRefillProgram,
  listRefillSubscriptions,
  listSubscribableItems,
  openRefillCycle,
  RefillCycleApprovalDenied,
  RefillSubscriptionError,
  releaseRefillCycle,
  setRefillSubscriptionPaused,
  startRefillCycleCheckout,
  verifyRefillCyclePharmacistPin,
} from '@/lib/pharmacy/refill-subscriptions';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import {
  actorMayRefund,
  authenticateRefundPin,
  REFUND_FORBIDDEN,
  REFUND_PIN_BLOCKED,
  refundApprovalAudit,
} from '@/lib/pharmacy/refund-authorization';
import { annotateAudit } from '@/server/audit';
import type { LedgerScope } from '@/lib/pharmacy/stock-ledger';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { assertInOrganization } from '../org-refs';
import { capabilityProcedure, protectedProcedure, router, type TRPCContext } from '../trpc';
import { isSupportSessionActor, refuseSupportSession } from '@/lib/tenancy/support-session-rule';

const branchId = z.string().trim().min(1).max(128);
const missingPrescriptionReason = z.string().trim().max(MAX_PRESCRIPTION_REASON_LENGTH).optional();
const staffProcedure = capabilityProcedure('pharmacy:orders');
const txDb = (tx: unknown) => tx as ScopedDb;

async function scopeFor(ctx: TRPCContext, branch: string): Promise<LedgerScope> {
  const organizationId = ctx.entitlements?.organizationId;
  const actorId = ctx.session?.user?.id;
  if (!organizationId || !actorId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  await assertInOrganization(ctx.db.pharmacyBranch, organizationId, [branch], { active: true });
  return { organizationId, branchId: branch, actorId };
}

const outsideScope = () =>
  new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });

/**
 * DEV-845 / OW3: whoever works at every branch reaches every active branch without an
 * assignment: the owner, or a holder of the personal all-branches grant (`branchReach`), and only
 * when no live DENY rule exists. Role ADMIN and `admin:access` do not cross branches.
 */
async function hasTenantWideOrdersAccess(
  ctx: TRPCContext,
  organizationId: string,
  actorId: string
): Promise<boolean> {
  // As before OW3: anyone with ANY live DENY rule (personal or role) is never organisation-wide
  // here, a holder of the grant included.
  const member = await ctx.db.user.findFirst({
    where: { id: actorId, organizationId, status: 'ACTIVE' },
    select: {
      organizationRole: { select: { permissions: { select: { effect: true } } } },
      permissionOverrides: {
        where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        select: { effect: true },
      },
    },
  });
  if (!member) return false;
  const rules = [...member.permissionOverrides, ...(member.organizationRole?.permissions ?? [])];
  if (rules.some((rule) => rule.effect === 'DENY')) return false;
  return reachesAllBranches(ctx.db, { organizationId, actorId }, ORDERING_REACH);
}

/** The session tenant and actor, or UNAUTHORIZED / FORBIDDEN. */
function staffActor(ctx: TRPCContext) {
  const organizationId = ctx.entitlements?.organizationId;
  const actorId = ctx.session?.user?.id;
  if (!organizationId || !actorId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  if (ctx.session?.user?.organizationId !== organizationId) throw outsideScope();
  return { organizationId, actorId };
}

/**
 * DEV-845: `pharmacy:orders` says what a staff member may do; this says where.
 * A staff procedure acts only at a branch the session user holds an active
 * assignment to. The owner or an all-branches holder (with no live DENY rule) keeps every active branch, and
 * that exception is written to the audit entry. A solo owner assigned to the
 * branch passes on the assignment alone.
 */
async function staffScopeFor(ctx: TRPCContext, branch: string): Promise<LedgerScope> {
  const scope = await scopeFor(ctx, branch);
  staffActor(ctx);
  const assignment = await ctx.db.pharmacyBranchAssignment.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: branch,
      userId: scope.actorId,
      active: true,
    },
    select: { id: true },
  });
  if (assignment) return scope;
  if (await hasTenantWideOrdersAccess(ctx, scope.organizationId, scope.actorId)) {
    annotateAudit(ctx, {
      targetType: 'PharmacyBranch',
      targetId: branch,
      metadata: {
        branchId: branch,
        reason: 'tenant-admin-orders-access-without-branch-assignment',
      },
    });
    return scope;
  }
  throw outsideScope();
}

/**
 * DEV-845: the branches a branch-less staff read covers: `null` for a tenant
 * admin or owner (every branch), otherwise the caller's active assignments.
 */
async function staffBranchIds(ctx: TRPCContext): Promise<string[] | null> {
  const { organizationId, actorId } = staffActor(ctx);
  if (await hasTenantWideOrdersAccess(ctx, organizationId, actorId)) return null;
  const rows = await ctx.db.pharmacyBranchAssignment.findMany({
    where: {
      organizationId,
      userId: actorId,
      active: true,
      branch: { organizationId, active: true },
    },
    select: { branchId: true },
  });
  return rows.map((row) => row.branchId);
}

async function holds(ctx: TRPCContext, action: 'pharmacy:dispense' | 'pharmacy:counter') {
  if (!ctx.session?.user) return false;
  return can(subjectFromSession(ctx.session.user), action, undefined, {
    db: ctx.db,
    source: 'TRPC',
    ip: ctx.requestMeta.ip,
  });
}

/** Bind the branch for branch-scoped row-level security, as the counter's khata path does. */
async function bindBranch(db: ScopedDb, branch: string) {
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branch}, true)`;
}

async function isStaff(ctx: TRPCContext) {
  if (!ctx.session?.user) return false;
  return can(subjectFromSession(ctx.session.user), 'pharmacy:orders', undefined, {
    db: ctx.db,
    source: 'TRPC',
    ip: ctx.requestMeta.ip,
  });
}

function fail(error: unknown): never {
  if (error instanceof PharmacyPortalError) {
    const code =
      error.reason === 'REQUEST_NOT_FOUND' || error.reason === 'CUSTOMER_NOT_FOUND'
        ? 'NOT_FOUND'
        : error.reason === 'KIND_NOT_ALLOWED'
          ? 'FORBIDDEN'
          : 'BAD_REQUEST';
    throw new TRPCError({ code, message: error.reason });
  }
  if (error instanceof FamilyKhataError || error instanceof PharmacySettlementError)
    throw new TRPCError({ code: 'BAD_REQUEST', message: error.reason });
  if (error instanceof BranchOperationDeniedError)
    throw new TRPCError({ code: 'FORBIDDEN', message: error.reason });
  if (error instanceof PharmacyDeliveryError)
    throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
  if (error instanceof PharmacyRxReferenceError)
    throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
  if (error instanceof ControlledRestorationDenied)
    throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
  if (error instanceof PharmacyRxSaleDenied)
    throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
  if (error instanceof RefillCycleApprovalDenied)
    throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
  if (error instanceof RefillSubscriptionError) {
    const code =
      error.reason === 'SUBSCRIPTION_NOT_FOUND' ||
      error.reason === 'CYCLE_NOT_FOUND' ||
      error.reason === 'CUSTOMER_NOT_FOUND' ||
      error.reason === 'PRESCRIPTION_NOT_FOUND'
        ? 'NOT_FOUND'
        : error.reason === 'PHARMACIST_APPROVAL_REQUIRED'
          ? 'FORBIDDEN'
          : 'BAD_REQUEST';
    throw new TRPCError({ code, message: error.reason });
  }
  if (error instanceof PharmacyCustomerOrderError) {
    const code =
      error.reason === 'ORDER_NOT_FOUND' || error.reason === 'CUSTOMER_NOT_FOUND'
        ? 'NOT_FOUND'
        : error.reason === 'STAFF_ACCESS_REQUIRED'
          ? 'FORBIDDEN'
          : error.reason === 'REQUEST_KEY_CONFLICT'
            ? 'CONFLICT'
            : 'BAD_REQUEST';
    throw new TRPCError({ code, message: error.reason });
  }
  throw error;
}

async function authorizeOrderRefund(
  ctx: TRPCContext,
  scope: LedgerScope,
  managerPin: string | undefined,
  action: string
) {
  const actor = ctx.session?.user;
  if (
    !actor ||
    !(await actorMayRefund(ctx.db, actor)) ||
    !(await actorManagesBranchDrawers(ctx.db, actor, scope.organizationId, scope.branchId, {
      source: 'TRPC',
    }))
  )
    throw new TRPCError({ code: 'FORBIDDEN', message: REFUND_FORBIDDEN });
  // An independent transaction, so a refused PIN commits its lockout strike.
  const pin = managerPin
    ? await authenticateRefundPin({
        organizationId: scope.organizationId,
        actorId: scope.actorId,
        pin: managerPin,
        action,
      })
    : { blocked: REFUND_PIN_BLOCKED };
  annotateAudit(ctx, {
    metadata: refundApprovalAudit({
      initiatedById: scope.actorId,
      approverId: scope.actorId,
      pin,
    }),
  });
  if ('blocked' in pin) throw new TRPCError({ code: 'FORBIDDEN', message: pin.blocked });
}

const subscriptionId = z.string().min(1).max(128);
const cycleId = z.string().min(1).max(128);

const orderLine = z
  .object({
    medicineId: z.string().min(1),
    presentationId: z.string().min(1),
    packLevelId: z.string().min(1),
    saleUnit: z.literal('PACK'),
    quantity: z.number().int().positive().max(100),
    quotedPack: z
      .object({
        unitsPerPack: z.number().int().positive(),
        unitPriceMinor: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const pharmacyOrderingRouter = router({
  deliveryCommand: staffProcedure.input(deliveryCommandInput).mutation(async ({ ctx, input }) => {
    if (input.controlledWitness || input.managerPin)
      annotateAudit(ctx, {
        skipInput: true,
        targetType: 'PharmacyCustomerOrder',
        targetId: input.orderId,
      });
    if (input.controlledWitness && isSupportSessionActor(ctx))
      throw new TRPCError({ code: 'FORBIDDEN' });
    try {
      return await ctx.db.$transaction(async (tx) => {
        const scope = await staffScopeFor(ctx, input.branchId);
        return recordDeliveryCommand(txDb(tx), scope, input, {
          // DEV-821: a COD remit goes into a till the actor runs, unless a manager or owner.
          actorIsManager:
            input.action === 'REMIT' &&
            (await actorManagesBranchDrawers(
              ctx.db,
              ctx.session.user,
              scope.organizationId,
              scope.branchId,
              { source: 'TRPC' }
            )),
          // DEV-647 / DEV-786: a physical return that refunds cash or returns a completed sale
          // needs a manager or owner PIN.
          // P37: the refund is paid from any open till of the branch, so the actor must also
          // pass the counter's drawer decision (explicit counter DENY wins, branch assignment).
          authorizeRefund: () =>
            authorizeOrderRefund(ctx, scope, input.managerPin, 'pharmacyOrdering.deliveryCommand'),
        });
      });
    } catch (error) {
      fail(error);
    }
  }),
  branches: protectedProcedure.query(async ({ ctx }) => {
    const organizationId = ctx.entitlements.organizationId;
    // Staff are offered only the branches they are assigned to; the owner and an
    // all-branches holder keep every branch. A customer sees every branch they can order from.
    const staffBranches = (await isStaff(ctx)) ? await staffBranchIds(ctx) : null;
    const [branches, organization, customer] = await Promise.all([
      ctx.db.pharmacyBranch.findMany({
        where: {
          organizationId,
          active: true,
          ...(staffBranches ? { id: { in: staffBranches } } : {}),
        },
        select: { id: true, name: true, city: true, addressLine: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      ctx.db.organization.findUnique({
        where: { id: organizationId },
        select: { currency: true },
      }),
      ctx.db.pharmacyCustomer.findFirst({
        where: { organizationId, userId: ctx.session.user.id, active: true },
        select: { id: true, displayName: true },
      }),
    ]);
    return { branches, currency: organization?.currency ?? 'PKR', customer };
  }),

  catalog: protectedProcedure
    .input(z.object({ branchId, search: z.string().trim().max(120).optional() }).strict())
    .query(async ({ ctx, input }) =>
      ctx.db.$transaction(async (tx) =>
        listStorefrontCatalog(
          txDb(tx),
          // A staff caller reads only a branch they are assigned to (or all branches for the
          // owner / all-branches holder); a portal customer keeps the customer scope.
          (await isStaff(ctx))
            ? await staffScopeFor(ctx, input.branchId)
            : await scopeFor(ctx, input.branchId),
          input.search
        )
      )
    ),

  mine: protectedProcedure.query(({ ctx }) =>
    listMyCustomerOrders(ctx.db, ctx.entitlements.organizationId, ctx.session.user.id)
  ),

  place: protectedProcedure
    .input(
      z
        .object({
          branchId,
          customerId: z.string().min(1).optional(),
          fulfillment: z.enum(['COLLECT', 'DELIVER']),
          intendedPaymentMethod: z.enum(['CASH', 'CARD', 'BANK_TRANSFER', 'WALLET', 'CREDIT']),
          addressLine: z.string().trim().min(1).max(300).optional(),
          city: z.string().trim().min(1).max(120).optional(),
          deliveryInstructions: z.string().trim().max(500).optional(),
          clientRequestKey: z.string().trim().min(8).max(128),
          lines: z.array(orderLine).min(1).max(30),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const staff = await isStaff(ctx);
        // DEV-845: any staff caller is bound to their branch scope, whether or not they order
        // on behalf of a customer; a portal customer ordering for themselves is not.
        return await ctx.db.$transaction(async (tx) =>
          placeCustomerOrder(
            txDb(tx),
            staff ? await staffScopeFor(ctx, input.branchId) : await scopeFor(ctx, input.branchId),
            { ...input, staff }
          )
        );
      } catch (error) {
        fail(error);
      }
    }),

  cancelMine: protectedProcedure
    .input(z.object({ branchId, orderId: z.string().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          cancelMyCustomerOrder(txDb(tx), await scopeFor(ctx, input.branchId), input.orderId)
        );
      } catch (error) {
        fail(error);
      }
    }),

  shopQueue: staffProcedure
    .meta(refuseSupportSession)
    .input(z.object({ branchId }).strict())
    .query(async ({ ctx, input }) => {
      const scope = await staffScopeFor(ctx, input.branchId);
      return ctx.db.$transaction((tx) => listShopRequests(txDb(tx), scope));
    }),

  shopPrescription: staffProcedure
    .meta(refuseSupportSession)
    .input(z.object({ branchId, requestId: z.string().trim().min(1).max(128) }).strict())
    .query(async ({ ctx, input }) => {
      const scope = await staffScopeFor(ctx, input.branchId);
      annotateAudit(ctx, {
        targetType: 'PharmacyShopOrder',
        targetId: input.requestId,
        skipInput: true,
        metadata: { branchId: input.branchId },
      });
      try {
        return await ctx.db.$transaction((tx) =>
          readShopPrescription(txDb(tx), scope, input.requestId)
        );
      } catch (error) {
        fail(error);
      }
    }),

  shopDecide: staffProcedure
    .meta(refuseSupportSession)
    .input(
      z
        .object({
          branchId,
          requestId: z.string().trim().min(1).max(128),
          decision: z.enum(['ACCEPT', 'REJECT']),
          missingPrescriptionReason,
          reviewedImage: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      annotateAudit(ctx, {
        targetType: 'PharmacyShopOrder',
        targetId: input.requestId,
        skipInput: true,
        metadata: { branchId: input.branchId, decision: input.decision },
      });
      const scope = await staffScopeFor(ctx, input.branchId);
      try {
        return await ctx.db.$transaction((tx) => decideShopRequest(txDb(tx), scope, input));
      } catch (error) {
        fail(error);
      }
    }),

  shopDispenseOptions: staffProcedure
    .meta(refuseSupportSession)
    .input(z.object({ branchId, orderId: z.string().trim().min(1).max(128) }).strict())
    .query(async ({ ctx, input }) => {
      const scope = await staffScopeFor(ctx, input.branchId);
      try {
        return await ctx.db.$transaction(async (tx) => {
          const db = txDb(tx);
          const lines = await shopDispenseOptions(db, scope, input.orderId);
          const witnesses = (await listRefillCyclePharmacists(db, scope)).filter(
            (row) => !row.self
          );
          return { lines, witnesses };
        });
      } catch (error) {
        fail(error);
      }
    }),

  shopDispense: staffProcedure
    .meta(refuseSupportSession)
    .input(
      shopDispenseSchema.extend({
        branchId,
        orderId: z.string().trim().min(1).max(128),
        runnerUserId: z.string().trim().min(1).max(128).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      annotateAudit(ctx, {
        targetType: 'PharmacyCustomerOrder',
        targetId: input.orderId,
        skipInput: true,
        metadata: { branchId: input.branchId },
      });
      const scope = await staffScopeFor(ctx, input.branchId);
      if (!(await mayReviewShopPrescription(ctx.db, scope)))
        throw new TRPCError({ code: 'FORBIDDEN' });
      const { witness, orderId, runnerUserId, references, patientAddress, rxSerialWritten } = input;
      // Keep failed PIN strikes even when the dispensing transaction rolls back.
      const approval = witness
        ? await withTenantDb(
            scope.organizationId,
            (db) =>
              verifyRefillCyclePharmacistPin(db, scope, witness, 'pharmacyOrdering.shopDispense'),
            { userId: scope.actorId, skipDrain: true }
          )
        : undefined;
      if (witness && (!approval || approval.approvedByUserId === scope.actorId))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'WITNESS_REQUIRED' });
      const evidence = {
        references,
        patientAddress,
        rxSerialWritten,
        approval: approval ?? undefined,
      };
      try {
        return await ctx.db.$transaction(async (tx) => {
          const db = txDb(tx);
          await bindBranch(db, scope.branchId);
          const linked = await db.pharmacyShopOrder.findFirst({
            where: {
              organizationId: scope.organizationId,
              branchId: scope.branchId,
              orderId,
              status: 'ACCEPTED',
              prescriptionNeeded: true,
            },
            select: { fulfillment: true },
          });
          if (!linked) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
          if (linked.fulfillment === 'DELIVER') {
            const order = await transitionCustomerOrder(
              db,
              scope,
              { orderId, action: 'dispatch', runnerUserId },
              undefined,
              evidence
            );
            return { saleId: order?.counterSaleId };
          }
          return startCustomerOrderCheckout(db, scope, orderId, evidence);
        });
      } catch (error) {
        fail(error);
      }
    }),

  staffQueue: staffProcedure
    .input(z.object({ branchId }).strict())
    .query(async ({ ctx, input }) =>
      ctx.db.$transaction(async (tx) =>
        listStaffCustomerOrders(txDb(tx), await staffScopeFor(ctx, input.branchId))
      )
    ),

  // DEV-845: runners at the caller's assigned branches (every branch for a tenant admin or owner).
  runners: staffProcedure
    .input(z.object({ branchId }).strict().optional())
    .query(async ({ ctx, input }) => {
      if (input) {
        const scope = await staffScopeFor(ctx, input.branchId);
        return eligibleOrderRunners(ctx.db, scope.organizationId, [scope.branchId]);
      }
      return eligibleOrderRunners(
        ctx.db,
        ctx.entitlements.organizationId,
        await staffBranchIds(ctx)
      );
    }),

  // DEV-845: customers seen at the caller's assigned branches (an order, a sale
  // or a refill subscription there); every customer for the owner or an all-branches holder.
  customers: staffProcedure
    .input(z.object({ query: z.string().trim().max(120) }).optional())
    .query(async ({ ctx, input }) => {
      const organizationId = ctx.entitlements.organizationId;
      const branchIds = await staffBranchIds(ctx);
      if (branchIds?.length === 0) return [];
      const atBranch = branchIds ? { some: { organizationId, branchId: { in: branchIds } } } : null;
      return ctx.db.pharmacyCustomer.findMany({
        where: {
          organizationId,
          active: true,
          ...(input?.query
            ? {
                AND: [
                  {
                    OR: [
                      { displayName: { contains: input.query, mode: 'insensitive' as const } },
                      ...counterCustomerPhoneFilters(input.query, organizationId),
                    ],
                  },
                ],
              }
            : {}),
          ...(atBranch
            ? { OR: [{ orders: atBranch }, { sales: atBranch }, { refillSubscriptions: atBranch }] }
            : {}),
        },
        select: { id: true, displayName: true, phoneLast4: true },
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
        take: input === undefined ? 200 : 10,
      });
    }),

  transition: staffProcedure
    .input(
      z
        .object({
          branchId,
          orderId: z.string().min(1),
          action: z.enum([
            'accept',
            'pack',
            'ready',
            'dispatch',
            'cancel',
            'expire',
            'notCollected',
          ]),
          reason: z.string().trim().min(1).max(160).optional(),
          missingPrescriptionReason,
          controlledWitness: orderWitnessInput.optional(),
          verifiedLotIds: z.array(z.string().trim().min(1).max(128)).max(500).optional(),
          deviceId: z.string().trim().min(1).max(128).optional(),
          managerPin: z.string().trim().min(1).max(128).optional(),
          runnerUserId: z.string().min(1).optional(),
          deliveryDistanceMeters: z
            .number()
            .int()
            .min(0)
            .max(MAX_DELIVERY_DISTANCE_METERS)
            .optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      if (input.controlledWitness || input.managerPin)
        annotateAudit(ctx, {
          skipInput: true,
          targetType: 'PharmacyCustomerOrder',
          targetId: input.orderId,
        });
      if (input.action === 'notCollected' && isSupportSessionActor(ctx)) {
        annotateAudit(ctx, { skipInput: true, metadata: { supportSessionRefused: true } });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'A support session cannot close an uncollected order.',
        });
      }
      try {
        return await ctx.db.$transaction(async (tx) => {
          const scope = await staffScopeFor(ctx, input.branchId);
          return transitionCustomerOrder(txDb(tx), scope, input, () =>
            authorizeOrderRefund(ctx, scope, input.managerPin, 'pharmacyOrdering.transition')
          );
        });
      } catch (error) {
        fail(error);
      }
    }),

  startCheckout: staffProcedure
    .input(z.object({ branchId, orderId: z.string().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          startCustomerOrderCheckout(
            txDb(tx),
            await staffScopeFor(ctx, input.branchId),
            input.orderId
          )
        );
      } catch (error) {
        fail(error);
      }
    }),

  // DEV-15 (#762): customer PWA. A sign-in link for one customer; the customer
  // signs in with a code sent to their stored phone.
  portalLink: staffProcedure
    .meta(refuseSupportSession)
    .input(z.object({ branchId, customerId: z.string().trim().min(1).max(128) }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          mintPortalLink(txDb(tx), await staffScopeFor(ctx, input.branchId), input.customerId)
        );
      } catch (error) {
        fail(error);
      }
    }),

  // Open customer PWA requests for this branch. Refills and prescription-photo
  // orders are decided by a pharmacist; khata payments by the counter.
  portalQueue: protectedProcedure
    .input(z.object({ branchId }).strict())
    .query(async ({ ctx, input }) => {
      const [pharmacist, counter, orders] = await Promise.all([
        holds(ctx, 'pharmacy:dispense'),
        holds(ctx, 'pharmacy:counter'),
        isStaff(ctx),
      ]);
      if (!pharmacist && !counter && !orders) throw new TRPCError({ code: 'FORBIDDEN' });
      const requests = await ctx.db.$transaction(async (tx) => {
        const scope = await staffScopeFor(ctx, input.branchId);
        await bindBranch(txDb(tx), scope.branchId);
        return listPortalQueue(txDb(tx), scope);
      });
      return {
        requests,
        canVerifyPrescriptions: pharmacist,
        canConfirmPayments: counter,
        canSendCodes: portalWhatsAppReady(
          ctx.entitlements.organizationId,
          await readPortalWhatsAppConfig(ctx.entitlements.organizationId)
        ),
      };
    }),

  portalDecide: protectedProcedure
    .input(
      z
        .object({
          branchId,
          requestId: z.string().trim().min(1).max(128),
          decision: z.enum(['VERIFY', 'REJECT']),
          note: z.string().trim().max(500).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      // Server-side permission: a refill or prescription-photo order needs the
      // pharmacist dispensing permission; rejecting a payment notice needs counter access.
      const allowed: PortalRequestKind[] = [];
      if (await holds(ctx, 'pharmacy:dispense')) allowed.push('REFILL', 'RX_ORDER');
      if (await holds(ctx, 'pharmacy:counter')) allowed.push('KHATA_PAYMENT');
      if (!allowed.length) throw new TRPCError({ code: 'FORBIDDEN' });
      try {
        return await ctx.db.$transaction(async (tx) => {
          const scope = await staffScopeFor(ctx, input.branchId);
          await bindBranch(txDb(tx), scope.branchId);
          return decidePortalRequest(txDb(tx), scope, input, allowed);
        });
      } catch (error) {
        fail(error);
      }
    }),

  portalConfirmPayment: capabilityProcedure('pharmacy:counter')
    .input(
      z
        .object({
          branchId,
          requestId: z.string().trim().min(1).max(128),
          // Optional: the server books on today; any other client date is refused.
          businessDate: z.date().optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) => {
          const scope = await staffScopeFor(ctx, input.branchId);
          await bindBranch(txDb(tx), scope.branchId);
          return confirmPortalKhataPayment(txDb(tx), scope, input);
        });
      } catch (error) {
        fail(error);
      }
    }),

  complete: staffProcedure
    .input(z.object({ branchId, orderId: z.string().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          completeCustomerOrder(txDb(tx), await staffScopeFor(ctx, input.branchId), input.orderId)
        );
      } catch (error) {
        fail(error);
      }
    }),

  // DEV-73: chronic refill program and monthly pack subscriptions.
  subscriptions: staffProcedure
    .input(z.object({ branchId }).strict())
    .query(async ({ ctx, input }) =>
      ctx.db.$transaction(async (tx) =>
        listRefillSubscriptions(txDb(tx), await staffScopeFor(ctx, input.branchId))
      )
    ),

  // DEV-73: the refill program screen. The same `pharmacy:orders` grant and branch
  // assignment as every subscription command; prescriptions need the dispensing grant.
  refillProgram: staffProcedure
    .input(z.object({ branchId }).strict())
    .query(async ({ ctx, input }) =>
      ctx.db.$transaction(async (tx) =>
        listRefillProgram(txDb(tx), await staffScopeFor(ctx, input.branchId))
      )
    ),

  subscriptionCatalog: staffProcedure
    .input(z.object({ branchId, search: z.string().trim().max(120).optional() }).strict())
    .query(async ({ ctx, input }) => {
      const scope = await staffScopeFor(ctx, input.branchId);
      return ctx.db.$transaction(async (tx) =>
        listSubscribableItems(txDb(tx), scope, input.search)
      );
    }),

  subscriptionCyclePrescriptions: staffProcedure
    .input(z.object({ branchId, cycleId }).strict())
    .query(async ({ ctx, input }) => {
      try {
        const scope = await staffScopeFor(ctx, input.branchId);
        // Prescription details are clinical: only a dispenser may read them here.
        if (!(await holds(ctx, 'pharmacy:dispense')))
          throw new TRPCError({ code: 'FORBIDDEN', message: 'PHARMACIST_APPROVAL_REQUIRED' });
        return await ctx.db.$transaction(async (tx) =>
          listRefillCyclePrescriptionCandidates(txDb(tx), scope, input.cycleId)
        );
      } catch (error) {
        fail(error);
      }
    }),

  subscriptionCycleApprovers: staffProcedure
    .input(z.object({ branchId }).strict())
    .query(async ({ ctx, input }) => {
      const scope = await staffScopeFor(ctx, input.branchId);
      return ctx.db.$transaction(async (tx) => listRefillCyclePharmacists(txDb(tx), scope));
    }),

  createSubscription: staffProcedure
    .input(
      z
        .object({
          branchId,
          customerId: z.string().min(1),
          medicineId: z.string().min(1),
          presentationId: z.string().min(1),
          packLevelId: z.string().min(1),
          packsPerCycle: z.number().int().min(1).max(100),
          cycleDays: z.number().int().min(1).max(180).optional(),
          reminderLeadDays: z.number().int().min(0).max(30).optional(),
          fulfillment: z.enum(['COLLECT', 'DELIVER']),
          paymentMode: z.enum(['PREPAY', 'KHATA']),
          firstDueAt: z.coerce.date(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          createRefillSubscription(txDb(tx), await staffScopeFor(ctx, input.branchId), input)
        );
      } catch (error) {
        fail(error);
      }
    }),

  setSubscriptionStatus: staffProcedure
    .input(
      z.object({ branchId, subscriptionId, action: z.enum(['pause', 'resume', 'cancel']) }).strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) => {
          const scope = await staffScopeFor(ctx, input.branchId);
          return input.action === 'cancel'
            ? cancelRefillSubscription(txDb(tx), scope, input.subscriptionId)
            : setRefillSubscriptionPaused(
                txDb(tx),
                scope,
                input.subscriptionId,
                input.action === 'pause'
              );
        });
      } catch (error) {
        fail(error);
      }
    }),

  openSubscriptionCycle: staffProcedure
    .input(z.object({ branchId, subscriptionId }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          openRefillCycle(txDb(tx), await staffScopeFor(ctx, input.branchId), input.subscriptionId)
        );
      } catch (error) {
        fail(error);
      }
    }),

  openDueSubscriptionCycles: staffProcedure
    .input(z.object({ branchId }).strict())
    .mutation(async ({ ctx, input }) => {
      const scope = await staffScopeFor(ctx, input.branchId);
      const due = await ctx.db.$transaction(async (tx) =>
        listDueRefillSubscriptionIds(txDb(tx), scope)
      );
      const opened: string[] = [];
      const skipped: { subscriptionId: string; reason: string }[] = [];
      // One transaction per subscriber: a stock-out never undoes another's hold.
      for (const id of due) {
        try {
          const cycle = await ctx.db.$transaction(async (tx) =>
            openRefillCycle(txDb(tx), scope, id)
          );
          opened.push(cycle.id);
        } catch (error) {
          if (!(error instanceof RefillSubscriptionError)) fail(error);
          skipped.push({ subscriptionId: id, reason: error.reason });
        }
      }
      return { opened, skipped };
    }),

  approveSubscriptionCycle: staffProcedure
    .input(
      z
        .object({
          branchId,
          cycleId,
          pharmacistPin: z
            .object({
              staffProfileId: z.string().min(1).max(128),
              pin: z.string().regex(/^\d{4,8}$/),
            })
            .strict(),
          // The prescription line the pharmacist confirms covers this cycle (no exception).
          prescriptionLineId: z.string().min(1).max(128),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const scope = await staffScopeFor(ctx, input.branchId);
        // The PIN check commits in its own transaction so a wrong PIN keeps its
        // lockout strike even though the approval is refused.
        const approval = await withTenantDb(
          scope.organizationId,
          (credentialDb) =>
            verifyRefillCyclePharmacistPin(credentialDb, scope, input.pharmacistPin),
          { userId: scope.actorId, skipDrain: true }
        );
        annotateAudit(ctx, {
          metadata: {
            policy: 'PHARMACIST_PIN_REAUTH',
            approverId: approval?.approvedByUserId ?? null,
            pinVerified: Boolean(approval),
          },
        });
        if (!approval) throw new RefillCycleApprovalDenied();
        return await ctx.db.$transaction(async (tx) =>
          approveRefillCycle(txDb(tx), scope, input.cycleId, approval, {
            prescriptionLineId: input.prescriptionLineId,
          })
        );
      } catch (error) {
        fail(error);
      }
    }),

  releaseSubscriptionCycle: staffProcedure
    .input(z.object({ branchId, cycleId }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          releaseRefillCycle(txDb(tx), await staffScopeFor(ctx, input.branchId), input.cycleId)
        );
      } catch (error) {
        fail(error);
      }
    }),

  startSubscriptionCycleCheckout: staffProcedure
    .input(z.object({ branchId, cycleId }).strict())
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.$transaction(async (tx) =>
          startRefillCycleCheckout(
            txDb(tx),
            await staffScopeFor(ctx, input.branchId),
            input.cycleId
          )
        );
      } catch (error) {
        fail(error);
      }
    }),
});
