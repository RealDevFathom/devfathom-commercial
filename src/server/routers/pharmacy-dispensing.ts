import { Prisma } from '@/generated/prisma/client';
import { z } from 'zod';
import { can, subjectFromSession } from '@/lib/abac';
import { auditedProtectedProcedure, capabilityProcedure, router } from '../trpc';
import { TRPCError } from '@trpc/server';
import { annotateAuditBranch } from '../audit-branch';
import type { TRPCContext } from '../trpc';
import { annotateAudit } from '@/server/audit';
import { authenticateRefundPin } from '@/lib/pharmacy/refund-authorization';
import { readOwnPinState } from '@/lib/pharmacy/own-pin';
import { NO_PIN_SET_MESSAGE } from '@/lib/pharmacy/own-pin-policy';
import { actorIsPharmacyOwner } from '@/lib/pharmacy/procurement-access';
import { counterBranchAssignmentDenial } from '@/lib/pharmacy/counter-capability';
import { billReceiptLabel } from '@/lib/pharmacy/bill-receipt-label';
import {
  assertRxSelfSignAllowed,
  declaredSoloMetadata,
  otherRxReviewSigners,
  RX_REVIEW_SIGNER_MESSAGES,
  RX_SELF_SIGN_AUDIT_ACTION,
  rxReviewSignerDenial,
  RX_SELF_SIGN_POLICY,
  RxSelfSignError,
  selfSignRxReview,
} from '@/lib/pharmacy/rx-review-self-sign';
import {
  latestGatingDecision,
  latestGatingOf,
  lockReviewItem,
  readLineReviewRelease,
  readOverrideBarred,
  readPrescriptionLineRefusals,
  reviewRelease,
  reviewReleaseState,
} from '@/lib/pharmacy/review-release';
import { RX_ON_DUTY_DECLARATION } from '@/lib/pharmacy/rx-solo-shift';
import { readRxSoloShiftPolicy } from '@/lib/pharmacy/rx-solo-shift-policy';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { refuseSupportSessionClinical } from '@/lib/tenancy/support-session-rule';

const dispense = capabilityProcedure('pharmacy:dispense');

/**
 * DEV-913: a review or substitution is about one counter sale line, so its audit
 * entry carries that sale's branch. Read only for the entry; a line that does not
 * resolve leaves it workspace-wide and the write decides the outcome as before.
 * DEV-955: a line that does resolve is at a branch, and the caller must be allowed
 * to act there (the counter's branch rule: an active assignment, or an organization
 * ADMIN). A pharmacist of another branch of this organization is refused.
 */
async function assertSaleLineBranch(
  ctx: TRPCContext,
  saleLineId: string,
  options: { mustExist?: boolean } = {}
) {
  const line = await ctx.db.pharmacySaleLine.findFirst({
    where: { id: saleLineId, organizationId: ctx.entitlements?.organizationId },
    select: { branchId: true, saleId: true, prescriptionLineId: true },
  });
  annotateAuditBranch(ctx, line?.branchId);
  if (!line) {
    // X7: queueing a review needs the line; a missing or foreign line is never queued.
    if (options.mustExist)
      throw new TRPCError({ code: 'NOT_FOUND', message: 'This sale line was not found.' });
    return;
  }
  const organizationId = ctx.entitlements?.organizationId;
  if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  if (
    await counterBranchAssignmentDenial(
      ctx.db as unknown as ScopedDb,
      ctx.session!.user,
      organizationId,
      line.branchId
    )
  )
    throw new TRPCError({ code: 'FORBIDDEN', message: RX_REVIEW_SIGNER_MESSAGES.BRANCH });
  return line;
}

// DEV-832: dispensing queues show who the prescription is for, nothing more.
// CNIC, phone, address and date of birth stay behind the audited, masked
// patient-read route (`pharmacyPrescriptions.readPatient`).
const queuePatient = { select: { id: true, displayName: true } } as const;

function canReadQueuePatients(ctx: TRPCContext) {
  return can(subjectFromSession(ctx.session!.user), 'pharmacy:prescriptions', undefined, {
    db: ctx.db,
    source: 'TRPC',
    ip: ctx.requestMeta.ip,
  });
}

// The review item records its counter sale line as an id, without a Prisma
// relation. Join on that exact line: one prescription can be filled at several branches.
export async function clinicalReviewScope(ctx: TRPCContext, pendingBranches?: string[]) {
  const organizationId = ctx.entitlements?.organizationId;
  if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  const userId = ctx.session!.user.id;
  const owner = await actorIsPharmacyOwner(ctx.db, organizationId, userId);
  if (owner && !pendingBranches) return { organizationId };
  if (pendingBranches?.length === 0) return { organizationId, id: { in: [] as string[] } };

  const reviews = await ctx.db.$queryRaw<{ id: string }[]>`
    SELECT review.id
    FROM pharmacy_pharmacist_review_items review
    JOIN pharmacy_sale_lines line
      ON line."organizationId" = review."organizationId" AND line.id = review."saleLineId"
    JOIN pharmacy_branches branch
      ON branch."organizationId" = line."organizationId" AND branch.id = line."branchId"
    ${
      owner
        ? Prisma.empty
        : Prisma.sql`JOIN pharmacy_branch_assignments assignment
      ON assignment."organizationId" = branch."organizationId" AND assignment."branchId" = branch.id
    JOIN users member
      ON member."organizationId" = assignment."organizationId" AND member.id = assignment."userId"
      AND member.status='ACTIVE' AND assignment."userId"=${userId} AND assignment.active`
    }
    WHERE review."organizationId" = ${organizationId} AND branch.active
      ${
        pendingBranches
          ? Prisma.sql`AND branch.id IN (${Prisma.join(pendingBranches)})
        AND pharmacy_rx_review_pending(review."organizationId", review.id)`
          : Prisma.empty
      }
  `;
  return { organizationId, id: { in: reviews.map((review) => review.id) } };
}

/** DEV-1071: who may overturn a pharmacist's refusal, in plain words. */
export const REFUSAL_OVERRIDE_NEEDS_SAFETY =
  'Overriding a pharmacist’s refusal needs the Controlled medicines and safety permission at this branch.';

const RX_SELF_SIGN_CODES: Record<RxSelfSignError['reason'], TRPCError['code']> = {
  NOT_FOUND: 'NOT_FOUND',
  NOT_REQUESTER: 'FORBIDDEN',
  NOT_ALLOWED: 'FORBIDDEN',
  CONTROLLED: 'FORBIDDEN',
  ALREADY_SIGNED: 'CONFLICT',
  REFUSED: 'FORBIDDEN',
  SECOND_PHARMACIST: 'FORBIDDEN',
  STALE_DECLARATION: 'BAD_REQUEST',
};

function rxSelfSignFailure(error: unknown): never {
  if (error instanceof RxSelfSignError)
    throw new TRPCError({ code: RX_SELF_SIGN_CODES[error.reason], message: error.message });
  throw error;
}

/** DEV-950: why the person's own PIN was not accepted, in plain words. */
export const RX_SELF_SIGN_PIN_REFUSED = 'That PIN was not accepted. Enter your own PIN to sign.';
export const RX_SELF_SIGN_PIN_LOCKED =
  'Your PIN is locked after too many wrong tries. Wait until the lock ends, then try again.';

export const pharmacyDispensingRouter = router({
  // Separate, repeatable OTC-capable work queue. These holdings remain quarantined;
  // a verification task never grants permission to credit AVAILABLE inventory.
  // DEV-897: the queue stays inside the caller's active branch reach (OW3: assigned, or the
  // owner / an all-branches holder). A branch the
  // caller may not open gets the same refusal as one that does not exist.
  returnVerificationQueue: dispense
    .input(z.object({ branchId: z.string().min(1) }).strict())
    .query(async ({ ctx, input }) => {
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      const branch = await ctx.db.pharmacyBranch.findFirst({
        where: { id: input.branchId, organizationId },
      });
      if (!branch) throw new TRPCError({ code: 'NOT_FOUND' });
      const user = ctx.session!.user;
      if (
        user.organizationId !== organizationId ||
        (await counterBranchAssignmentDenial(
          ctx.db as unknown as ScopedDb,
          user,
          organizationId,
          input.branchId
        ))
      )
        throw new TRPCError({ code: 'NOT_FOUND' });
      return ctx.db.pharmacyReturnVerificationTask.findMany({
        where: { organizationId, branchId: input.branchId },
        orderBy: { requestedAt: 'asc' },
        include: {
          holding: {
            include: {
              location: { select: { name: true } },
              saleLine: { select: { medicine: { select: { productName: true } }, saleId: true } },
            },
          },
        },
      });
    }),
  reviewQueue: dispense.query(async ({ ctx }) => {
    const user = ctx.session!.user;
    const canViewPatients = await canReadQueuePatients(ctx);
    const items = await ctx.db.pharmacyPharmacistReviewItem.findMany({
      where: await clinicalReviewScope(ctx),
      orderBy: { requestedAt: 'asc' },
      include: {
        line: {
          include: {
            medicine: true,
            presentation: true,
            prescription: {
              select: {
                prescriber: { select: { id: true, name: true } },
                ...(canViewPatients && { patient: queuePatient }),
              },
            },
          },
        },
        decisions: { orderBy: { createdAt: 'asc' } },
      },
    });
    // DEV-1071: the pill shows the decision in force: a signed line refused later is refused,
    // also when the refusal was given on another bill of the same prescription line.
    const lineRefusals = await readPrescriptionLineRefusals(
      ctx.db as unknown as ScopedDb,
      ctx.entitlements?.organizationId,
      items.map((item) => item.prescriptionLineId)
    );
    // The review references its sale line by id. Only read bill status for those scoped lines.
    const lines = await ctx.db.pharmacySaleLine.findMany({
      where: {
        organizationId: ctx.entitlements?.organizationId,
        id: { in: items.map((item) => item.saleLineId) },
      },
      select: { id: true, sale: { select: { status: true } } },
    });
    const billStatus = new Map(lines.map(({ id, sale }) => [id, sale.status]));
    return {
      currentUserId: user.id,
      items: items.map((item) => {
        const decision = latestGatingOf(item.decisions);
        const release = reviewReleaseState(
          reviewRelease(decision, lineRefusals.get(item.prescriptionLineId))
        );
        const status = billStatus.get(item.saleLineId) ?? null;
        return {
          ...item,
          release,
          billStatus: status,
          // As in pharmacy_rx_review_pending, a refusal needs action only on a live bill.
          awaitingReview:
            !decision || (release === 'refused' && (status === 'OPEN' || status === 'HELD')),
          line: {
            ...item.line,
            prescription: {
              prescriber: item.line.prescription.prescriber,
              patient: canViewPatients ? item.line.prescription.patient : { displayName: null },
            },
          },
        };
      }),
    };
  }),
  // DEV-35: the substitution workspace opens for a dispensing pharmacist or a
  // Pharmacy Safety holder (the same pair the rail offers it to). Only a
  // dispensing pharmacist may record evidence (`recordSubstitution`), so the
  // read says which of the two this caller is.
  // QA-7: patient records are a separate permission. The patient (id and name
  // only, per DEV-832) is read and returned only for a caller holding
  // `pharmacy:prescriptions`, the patient-record permission `readPatient` enforces.
  substitutionWorkspace: auditedProtectedProcedure.query(async ({ ctx }) => {
    const user = ctx.session!.user;
    const subject = subjectFromSession(user);
    const options = { db: ctx.db, source: 'TRPC' as const, ip: ctx.requestMeta.ip };
    const canRecord =
      Boolean(user.id) && (await can(subject, 'pharmacy:dispense', undefined, options));
    if (
      !canRecord &&
      !(Boolean(user.id) && (await can(subject, 'pharmacy:safety', undefined, options)))
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission for this action.',
      });
    }
    const canViewPatients = await canReadQueuePatients(ctx);
    const items = await ctx.db.pharmacyPharmacistReviewItem.findMany({
      where: await clinicalReviewScope(ctx),
      orderBy: { requestedAt: 'desc' },
      include: {
        line: {
          include: {
            medicine: { include: { presentations: { orderBy: { presentation: 'asc' } } } },
            presentation: true,
            prescription: {
              select: { id: true, ...(canViewPatients && { patient: queuePatient }) },
            },
          },
        },
      },
    });
    // Review items reference a sale line by ID, without a Prisma relation.
    const sales = await ctx.db.pharmacySale.findMany({
      where: { lines: { some: { id: { in: items.map((item) => item.saleLineId) } } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        receiptNumber: true,
        createdAt: true,
        visibilityAnchor: { select: { code: true } },
        // Include non-prescription lines when numbering the rows of the bill.
        lines: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } },
      },
    });
    const references = new Map<
      string,
      { saleId: string; billReference: string; saleLineNumber: number }
    >();
    const occurrences = new Map<string, number>();
    for (const sale of sales) {
      const receipt = billReceiptLabel(sale, ctx.organization?.timezone);
      const label = `${sale.visibilityAnchor.code} · ${receipt}`;
      // Older receipts may repeat within a branch. Keep identical visible references distinct.
      const occurrence = (occurrences.get(label) ?? 0) + 1;
      occurrences.set(label, occurrence);
      const billReference = occurrence === 1 ? label : `${label} (${occurrence})`;
      sale.lines.forEach((line, index) =>
        references.set(line.id, {
          saleId: sale.id,
          billReference,
          saleLineNumber: index + 1,
        })
      );
    }
    const lines = items.map((item) => ({
      ...item,
      ...(references.get(item.saleLineId) ?? {
        saleId: null,
        billReference: null,
        saleLineNumber: null,
      }),
      line: {
        ...item.line,
        prescription: {
          id: item.line.prescription.id,
          patient: canViewPatients ? item.line.prescription.patient : null,
        },
      },
    }));
    return { canRecord, canViewPatients, lines };
  }),
  enqueueReview: dispense
    .input(
      z.object({ prescriptionLineId: z.string().min(1), saleLineId: z.string().min(1) }).strict()
    )
    .mutation(async ({ ctx, input }) => {
      await assertSaleLineBranch(ctx, input.saleLineId, { mustExist: true });
      return ctx.db.pharmacyPharmacistReviewItem.create({
        data: { ...input, requestedByUserId: ctx.session!.user.id },
      });
    }),
  // DEV-1071: a pharmacist's clinical decision, an override included, is never made by a
  // platform support session acting as that pharmacist.
  decideReview: dispense
    .meta(refuseSupportSessionClinical)
    .input(
      z
        .object({
          reviewItemId: z.string().min(1),
          kind: z.enum(['VERIFY', 'CLARIFY', 'REFUSE', 'OVERRIDE', 'COUNSEL', 'SIGN']),
          reason: z.string().trim().min(1).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      const item = await ctx.db.pharmacyPharmacistReviewItem.findFirst({
        where: { id: input.reviewItemId, organizationId },
        select: { saleLineId: true, prescriptionLineId: true },
      });
      const line = item
        ? await ctx.db.pharmacySaleLine.findFirst({
            where: { id: item.saleLineId, organizationId },
            select: { branchId: true },
          })
        : null;
      annotateAuditBranch(ctx, line?.branchId);
      if (!item || !line)
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'This prescription review was not found.',
        });
      // DEV-955: the decider must be allowed to sign at the sale's branch, by the same rule the
      // solo rule counts other signers with (`otherRxReviewSigners`): ACTIVE (not on leave), the
      // dispensing right, and branch reach through an assignment, ownership or all-branch access.
      const denial = await rxReviewSignerDenial(ctx.db as unknown as ScopedDb, {
        organizationId,
        branchId: line.branchId,
        userId: ctx.session!.user.id,
      });
      if (denial)
        throw new TRPCError({ code: 'FORBIDDEN', message: RX_REVIEW_SIGNER_MESSAGES[denial] });
      // X7: serialize identical requests. Recheck the current refusal under the same row
      // locks as a new decision before returning any previously recorded signature.
      await ctx.db
        .$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`rx-review-decision:${organizationId}:${input.reviewItemId}:${ctx.session!.user.id}:${input.kind}`}, 0))`;
      const db = ctx.db as unknown as ScopedDb;
      await lockReviewItem(db, organizationId, input.reviewItemId);
      // DEV-1071: the refusal this override was approved against. The database refuses the
      // override if another refusal is in force when it is written.
      let overturnedRefusalId: string | null = null;
      if (input.kind === 'SIGN' || input.kind === 'OVERRIDE') {
        // DEV-1071: the refusal that holds this item may have been given on another bill or
        // branch of the same prescription line; it binds the line until an override clears it.
        const { refusal, inForce } = await readLineReviewRelease(db, {
          organizationId,
          reviewItemId: input.reviewItemId,
        });
        if (refusal) {
          // Not anyone who opened, rang up or completed this bill or any bill of the line refused
          // since its last override, nor anyone who refused it since then.
          if (
            input.kind !== 'OVERRIDE' ||
            !input.reason ||
            (await readOverrideBarred(db, organizationId, input.reviewItemId)).has(
              ctx.session!.user.id
            )
          )
            throw new TRPCError({
              code: 'FORBIDDEN',
              message:
                'A refused review requires an override with a reason from a different pharmacist.',
            });
          // DEV-1071: overturning a refusal releases a medicine a pharmacist judged unsafe, so it
          // also needs the safety right. The decider is already admitted to the sale's branch
          // (rxReviewSignerDenial above).
          if (
            !(await can(subjectFromSession(ctx.session!.user), 'pharmacy:safety', undefined, {
              db: ctx.db,
              source: 'TRPC',
              ip: ctx.requestMeta.ip,
            }))
          )
            throw new TRPCError({ code: 'FORBIDDEN', message: REFUSAL_OVERRIDE_NEEDS_SAFETY });
          overturnedRefusalId = inForce!.id;
        }
      }
      const existing = await ctx.db.pharmacyPharmacistReviewDecision.findFirst({
        where: {
          organizationId,
          reviewItemId: input.reviewItemId,
          actorUserId: ctx.session!.user.id,
          kind: input.kind,
          reason: input.reason ?? null,
        },
        orderBy: { createdAt: 'desc' },
      });
      if (existing) {
        // A retry cannot authorize a new refusal with the reason from an old override.
        if (input.kind === 'OVERRIDE' && overturnedRefusalId)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This refusal needs a fresh review. Enter a new override reason.',
          });
        if (input.kind !== 'REFUSE') return existing;
        // An override on any bill clears the line-wide hold. A repeat refusal must
        // reinstate it even if this item's own latest decision is still REFUSE.
        const refusals = await readPrescriptionLineRefusals(db, organizationId, [
          item.prescriptionLineId,
        ]);
        if (refusals.get(item.prescriptionLineId)?.id === existing.id) return existing;
      }
      if (overturnedRefusalId)
        annotateAudit(ctx, {
          metadata: { reviewItemId: input.reviewItemId, overturnedRefusalId },
        });
      return ctx.db.pharmacyPharmacistReviewDecision.create({
        data: {
          ...input,
          ...(input.kind === 'OVERRIDE' && { overturnedRefusalId }),
          actorUserId: ctx.session!.user.id,
          signedAt: input.kind === 'SIGN' ? new Date() : undefined,
        },
      });
    }),
  // DEV-950: the counter asks, for the bill in front of it, which prescription lines still wait
  // for a pharmacist's signature and whether this person may sign one alone (the solo rule).
  // Read only; the sign itself re-checks everything (`selfSignReview`).
  counterSignStatus: dispense
    .input(z.object({ branchId: z.string().min(1), saleId: z.string().min(1) }).strict())
    .query(async ({ ctx, input }) => {
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      const user = ctx.session!.user;
      const db = ctx.db as unknown as ScopedDb;
      if (await counterBranchAssignmentDenial(db, user, organizationId, input.branchId))
        return { lines: [], pin: null };
      const saleLines = await ctx.db.pharmacySaleLine.findMany({
        where: { organizationId, branchId: input.branchId, saleId: input.saleId },
        select: { id: true, medicine: { select: { productName: true, controlled: true } } },
      });
      if (saleLines.length === 0) return { lines: [], pin: null };
      const items = await ctx.db.pharmacyPharmacistReviewItem.findMany({
        where: { organizationId, saleLineId: { in: saleLines.map((line) => line.id) } },
        orderBy: { requestedAt: 'asc' },
        select: {
          id: true,
          saleLineId: true,
          prescriptionLineId: true,
          requestedByUserId: true,
          decisions: latestGatingDecision,
        },
      });
      // DEV-1071: a refusal of the prescription line on any bill holds these lines too.
      const lineRefusals = await readPrescriptionLineRefusals(
        db,
        organizationId,
        items.map((item) => item.prescriptionLineId)
      );
      const waiting = items
        .map((item) => ({
          ...item,
          release: reviewRelease(item.decisions[0], lineRefusals.get(item.prescriptionLineId)),
        }))
        .filter((item) => !item.release.signature);
      if (waiting.length === 0) return { lines: [], pin: null };
      const [other] = await otherRxReviewSigners(db, {
        organizationId,
        branchId: input.branchId,
        actorId: user.id,
      });
      // DEV-960: with others on the staff list, the owner's "One pharmacist per shift" setting at
      // this branch lets the requester sign a non-controlled line by declaring they are the only
      // pharmacist on duty. The setting is read only when it could matter.
      const declarable =
        Boolean(other) &&
        waiting.some(
          (item) =>
            !item.release.refusal &&
            item.requestedByUserId === user.id &&
            !saleLines.find((saleLine) => saleLine.id === item.saleLineId)!.medicine.controlled
        ) &&
        (await readRxSoloShiftPolicy(db, organizationId, input.branchId)).enabled;
      const lines = waiting.map((item) => {
        const line = saleLines.find((saleLine) => saleLine.id === item.saleLineId)!;
        const mine = item.requestedByUserId === user.id;
        return {
          reviewItemId: item.id,
          saleLineId: item.saleLineId,
          productName: line.medicine.productName,
          controlled: line.medicine.controlled,
          rungUpByYou: mine,
          // The solo rule: nobody else at this branch could sign it, and it is not controlled.
          maySelfSign: !item.release.refusal && mine && !line.medicine.controlled && !other,
          // DEV-960: others are on the staff list, but the owner allows a declared solo sign-off.
          mayDeclareSolo:
            !item.release.refusal &&
            mine &&
            !line.medicine.controlled &&
            Boolean(other) &&
            declarable,
          askName: mine && other ? other.name : null,
        };
      });
      const pin = lines.some((line) => line.maySelfSign || line.mayDeclareSolo)
        ? await readOwnPinState(db, organizationId, user.id)
        : null;
      return {
        lines,
        pin,
        ...(declarable ? { declaration: { ...RX_ON_DUTY_DECLARATION } } : {}),
      };
    }),
  // DEV-950: the requester signs their own review under the solo rule, with their own PIN
  // re-entered now. Everything is refused before the PIN is checked when the rule does not apply,
  // so no lockout strike is spent on it.
  // DEV-1071: signing is a pharmacist's clinical decision; a support session may not make it.
  selfSignReview: dispense
    .meta(refuseSupportSessionClinical)
    .input(
      z
        .object({
          reviewItemId: z.string().min(1),
          // The signed-in pharmacist's own PIN, re-entered for every self-signature. The request
          // audit redacts it by key.
          pin: z.string().regex(/^\d{4,8}$/),
          // DEV-960: "I am the only pharmacist on duty now", confirmed for this signature. Only
          // used when others are on the staff list and the owner turned "One pharmacist per
          // shift" on at the branch; refused otherwise.
          declaration: z
            .object({
              onlyPharmacistOnDuty: z.literal(true),
              version: z.string().trim().min(1).max(100),
            })
            .strict()
            .optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      const actor = ctx.session!.user;
      const db = ctx.db as unknown as ScopedDb;
      let context;
      try {
        context = await assertRxSelfSignAllowed(db, {
          organizationId,
          actor,
          reviewItemId: input.reviewItemId,
          declaration: input.declaration,
        });
      } catch (error) {
        rxSelfSignFailure(error);
      }
      annotateAuditBranch(ctx, context.branchId);
      // Its own transaction (the shared own-PIN check and lockout), so a refused PIN keeps its
      // strike and its FAILURE audit entry although this request is refused.
      const pin = await authenticateRefundPin({
        organizationId,
        actorId: actor.id,
        pin: input.pin,
        action: RX_SELF_SIGN_AUDIT_ACTION,
        policy: RX_SELF_SIGN_POLICY,
        errorCode: 'RX_SELF_SIGN_PIN_REFUSED',
      });
      if ('blocked' in pin) {
        const state = await readOwnPinState(db, organizationId, actor.id);
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            state.state !== 'SET'
              ? NO_PIN_SET_MESSAGE
              : state.locked
                ? RX_SELF_SIGN_PIN_LOCKED
                : RX_SELF_SIGN_PIN_REFUSED,
        });
      }
      try {
        const signed = await selfSignRxReview(db, {
          organizationId,
          actor,
          reviewItemId: input.reviewItemId,
          declaration: input.declaration,
        });
        annotateAudit(ctx, {
          metadata: {
            policy: RX_SELF_SIGN_POLICY,
            selfApproved: true,
            pinVerified: true,
            selfApprovalAuditId: signed.auditId,
            reviewItemId: signed.reviewItemId,
            saleId: signed.saleId,
            saleLineId: signed.saleLineId,
            ...(signed.declared ? declaredSoloMetadata(signed.declared) : {}),
          },
        });
        return { decisionId: signed.decision.id, signedAt: signed.decision.signedAt };
      } catch (error) {
        rxSelfSignFailure(error);
      }
    }),
  recordSubstitution: dispense
    .input(
      z
        .object({
          evidenceReviewItemId: z.string().min(1),
          saleId: z.string().min(1),
          acknowledged: z.literal(true),
          prescriptionLineId: z.string().min(1),
          saleLineId: z.string().min(1),
          prescribedPresentationId: z.string().min(1),
          suppliedPresentationId: z.string().min(1),
          equivalenceBasis: z.string().trim().min(1),
          patientCommunication: z.string().trim().min(1),
          jurisdictionRuleRef: z.string().trim().min(1),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const saleLine = await assertSaleLineBranch(ctx, input.saleLineId);
      const { evidenceReviewItemId, saleId, acknowledged, ...record } = input;
      // The immutable review identifies the line on which the form captured evidence.
      // Each fill of the same prescription has its own review and sale line.
      const review = await ctx.db.pharmacyPharmacistReviewItem.findFirst({
        where: {
          id: evidenceReviewItemId,
          saleLineId: record.saleLineId,
          prescriptionLineId: record.prescriptionLineId,
          line: { presentationId: record.prescribedPresentationId },
        },
        select: { id: true },
      });
      // Controlled sales record their prescription on the fill created for this exact sale line.
      const controlledFill =
        saleLine?.prescriptionLineId === null
          ? await ctx.db.prescriptionFill.findFirst({
              where: { idempotencyKey: `controlled:${record.saleLineId}` },
              select: { prescriptionLineId: true },
            })
          : null;
      if (
        !saleLine ||
        saleLine.saleId !== saleId ||
        (saleLine.prescriptionLineId ?? controlledFill?.prescriptionLineId) !==
          record.prescriptionLineId ||
        !review
      )
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Choose the bill line again and enter its substitution evidence.',
        });
      annotateAudit(ctx, { metadata: { evidenceReviewItemId, saleId, acknowledged } });
      return ctx.db.pharmacySubstitutionRecord.create({
        data: { ...record, actorUserId: ctx.session!.user.id },
      });
    }),
});
