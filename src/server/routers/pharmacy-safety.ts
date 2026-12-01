import { can, subjectFromSession } from '@/lib/abac';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { annotateAudit } from '@/server/audit';
import { annotateAuditBranch } from '@/server/audit-branch';
import {
  appendControlledCorrection,
  assignedRegisterBranchIds,
  listControlledPinWitnesses,
} from '@/lib/pharmacy/controlled-register';
import { counterBranchAssignmentDenial } from '@/lib/pharmacy/counter-capability';
import { chooseRegisterPersonName } from '@/lib/pharmacy/register-print';
import {
  normalizeRegulatoryProvince,
  provinceName,
  rulesPendingLegalReview,
} from '@/lib/pharmacy/regulatory-profile-form';
import { maskCnic } from '@/lib/pharmacy/patient-prescriptions';
import { createInspectionPack } from '@/lib/pharmacy/inspection-pack';
import { installPharmacySopLibrary } from '@/lib/pharmacy/sop-library';
import { activeLegalHoldKeys } from '@/lib/pharmacy/retention';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  clearLockout,
  isLockedOut,
  registerFailedAttempt,
} from '@/lib/restaurant/operator-credentials';
import { verifyApprovalSecret } from '@/lib/approval-authenticator';
import { protectedProcedure, capabilityProcedure, router, type TRPCContext } from '../trpc';

async function organizationBranch(ctx: TRPCContext, branchId: string) {
  const organizationId = ctx.entitlements?.organizationId;
  const userId = ctx.session?.user?.id;
  if (!organizationId || !userId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  const assigned = await assignedRegisterBranchIds(ctx.db, organizationId, userId);
  if (!assigned.includes(branchId)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your pharmacy scope.' });
  }
  const branch = await ctx.db.pharmacyBranch.findFirst({
    where: { id: branchId, organizationId, active: true },
    select: { id: true },
  });
  if (!branch) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your pharmacy scope.' });
  }
  return organizationId;
}

async function canReviewControlledSale(
  ctx: TRPCContext,
  db: ScopedDb,
  organizationId: string,
  branchId: string
) {
  const userId = ctx.session!.user.id;
  if (ctx.support || ctx.session!.user.isSupportSession) return false;
  // The SQL rule recognizes the bootstrap system admin as an owner for both review actions.
  const [result] = await db.$queryRaw<
    { allowed: boolean }[]
  >`SELECT pharmacy_can_review_controlled_sale(${organizationId}, ${branchId}, ${userId}) AS allowed`;
  return result?.allowed === true;
}
const safety = capabilityProcedure('pharmacy:safety');
/** DEV-96: 100 years. Matches the cap in pharmacy_retention_days(). */
const MAX_RETENTION_DAYS = 36_525;

export const pharmacySafetyRouter = router({
  access: protectedProcedure.query(async ({ ctx }) => {
    const user = ctx.session?.user;
    if (!user) return { allowed: false };
    return {
      allowed: await can(subjectFromSession(user), 'pharmacy:safety', undefined, {
        db: ctx.db,
        source: 'TRPC',
      }),
    };
  }),
  controlledPharmacists: protectedProcedure
    .input(z.strictObject({ branchId: z.string().min(1) }).optional())
    .query(
      async ({ ctx, input }): Promise<Array<{ id: string; name: string; ownApproval?: true }>> => {
        const actor = subjectFromSession(ctx.session!.user);
        if (
          !(await can(actor, 'pharmacy:safety', undefined, { db: ctx.db })) &&
          !(await can(actor, 'pharmacy:dispense', undefined, { db: ctx.db }))
        ) {
          throw new TRPCError({ code: 'FORBIDDEN' });
        }
        const organizationId = ctx.entitlements?.organizationId;
        if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
        const others = await listControlledPinWitnesses(ctx.db, organizationId, actor.id);
        if (
          !input ||
          (await counterBranchAssignmentDenial(
            ctx.db,
            ctx.session!.user,
            organizationId,
            input.branchId
          ))
        )
          return others;
        const branch = await ctx.db.pharmacyBranch.findFirst({
          where: { organizationId, id: input.branchId, active: true },
          select: { requireSecondPharmacist: true },
        });
        if (branch?.requireSecondPharmacist !== false) return others;
        const own = await listControlledPinWitnesses(ctx.db, organizationId, actor.id, actor.id);
        return [...own.map((staff) => ({ ...staff, ownApproval: true as const })), ...others];
      }
    ),
  branches: safety.query(async ({ ctx }) => {
    const organizationId = ctx.entitlements?.organizationId;
    const userId = ctx.session?.user?.id;
    if (!organizationId || !userId) throw new TRPCError({ code: 'UNAUTHORIZED' });
    const assigned = await assignedRegisterBranchIds(ctx.db, organizationId, userId);
    if (assigned.length === 0) return [];
    return ctx.db.pharmacyBranch.findMany({
      where: { organizationId, active: true, id: { in: assigned } },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }),
  controlledRegister: safety
    .input(z.object({ branchId: z.string().min(1) }).strict())
    .query(async ({ ctx, input }) => {
      const organizationId = await organizationBranch(ctx, input.branchId);
      const now = new Date();
      const branch = await ctx.db.pharmacyBranch.findFirstOrThrow({
        where: { id: input.branchId, organizationId, active: true },
        select: {
          provinceCode: true,
          regulatoryProfiles: {
            where: {
              organizationId,
              effectiveFrom: { lte: now },
              OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
            },
            orderBy: { effectiveFrom: 'desc' },
            take: 1,
            select: { provinceCode: true, jurisdictionRuleSet: true },
          },
        },
      });
      // Use the exact version bound to the profile, not a newer published version.
      // Before a profile exists, still show the province's pending rules.
      const profile = branch.regulatoryProfiles[0];
      const ruleSet =
        profile?.jurisdictionRuleSet ??
        (await ctx.db.jurisdictionRuleSet.findFirst({
          where: {
            code: {
              in: [
                ...new Set([
                  branch.provinceCode,
                  normalizeRegulatoryProvince(branch.provinceCode),
                  `PK-${normalizeRegulatoryProvince(branch.provinceCode)}`,
                ]),
              ],
            },
            isPlaceholder: false,
            effectiveFrom: { lte: now },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
          },
          orderBy: { effectiveFrom: 'desc' },
        }));
      const entries = await ctx.db.pharmacyControlledRegisterEntry.findMany({
        where: { organizationId, branchId: input.branchId },
        orderBy: { serial: 'asc' },
        include: {
          patient: { select: { displayName: true, cnic: true } },
          prescriber: true,
          prescription: true,
          medicine: { select: { productName: true, manufacturer: true } },
          line: { include: { medicine: true } },
          correctsEntry: { select: { serial: true } },
          sourcePurchase: { select: { serial: true } },
          refEntry: { select: { serial: true } },
          incidents: { include: { approvals: true } },
        },
      });
      const lateEntries = entries.filter((entry) => entry.lateDispatchAt && entry.stockMovementId);
      const movements = lateEntries.length
        ? await ctx.db.pharmacyStockMovement.findMany({
            where: {
              organizationId,
              branchId: input.branchId,
              id: { in: lateEntries.map((entry) => entry.stockMovementId!) },
            },
            select: { id: true, actorId: true },
          })
        : [];
      const senderByMovement = new Map(movements.map((m) => [m.id, m.actorId]));
      const witnessIds = [
        ...new Set(
          [
            ...entries.map((entry) => entry.witnessedByUserId),
            ...entries
              .filter(
                (entry) => entry.lateDispatchAt || entry.witnessStatement || entry.lateSaleLineId
              )
              .map((entry) => entry.recordedByUserId),
            ...senderByMovement.values(),
          ].filter((id): id is string => typeof id === 'string')
        ),
      ];
      const [witnesses, staff] = witnessIds.length
        ? await Promise.all([
            ctx.db.user.findMany({
              where: { organizationId, id: { in: witnessIds } },
              select: { id: true, name: true },
            }),
            ctx.db.restaurantStaffProfile.findMany({
              where: { organizationId, userId: { in: witnessIds } },
              select: { userId: true, displayName: true },
            }),
          ])
        : [[], []];
      const userNames = new Map(witnesses.map((user) => [user.id, user.name]));
      const staffNames = new Map<string, string[]>();
      for (const profile of staff) {
        if (!profile.userId) continue;
        const names = staffNames.get(profile.userId) ?? [];
        names.push(profile.displayName);
        staffNames.set(profile.userId, names);
      }
      const personName = (id: string | null | undefined) =>
        id
          ? chooseRegisterPersonName([...(staffNames.get(id) ?? []), userNames.get(id)], id)
          : null;
      const mayReview = await canReviewControlledSale(ctx, ctx.db, organizationId, input.branchId);
      const missingControlledSales = mayReview
        ? await ctx.db.$queryRaw<
            {
              saleLineId: string;
              receiptNumber: number | null;
              completedAt: Date;
              productName: string;
              mayReview: boolean;
            }[]
          >`
            SELECT "saleLineId","receiptNumber","completedAt","productName",
              NOT pharmacy_is_controlled_sale_seller("organizationId","branchId","saleLineId",${ctx.session!.user.id}) AS "mayReview"
            FROM pharmacy_missing_controlled_sales
             WHERE "organizationId"=${organizationId} AND "branchId"=${input.branchId}
             ORDER BY "completedAt","saleLineId"`
        : [];
      const lateLines = [
        ...new Set(
          entries.map((entry) => entry.lateSaleLineId).filter((id): id is string => Boolean(id))
        ),
      ];
      const acknowledgements = lateLines.length
        ? await ctx.db.pharmacyLateSaleAcknowledgement.findMany({
            where: { organizationId, branchId: input.branchId, saleLineId: { in: lateLines } },
            select: { saleLineId: true },
          })
        : [];
      const seen = new Set(acknowledgements.map((ack) => ack.saleLineId));
      const pendingLateLines = lateLines.filter((id) => !seen.has(id));
      return {
        provinceName: provinceName(profile?.provinceCode ?? branch.provinceCode),
        pendingLegalReview: ruleSet ? rulesPendingLegalReview(ruleSet) : false,
        lateSaleAttentionCount: pendingLateLines.length,
        pendingLateLines: pendingLateLines.filter(
          (id) =>
            !entries.some(
              (row) =>
                row.lateSaleLineId === id &&
                (row.recordedByUserId === ctx.session!.user.id ||
                  row.witnessedByUserId === ctx.session!.user.id)
            )
        ),
        missingControlledSales,
        mayAcknowledge: pendingLateLines.length > 0 && mayReview,
        entries: entries.map((entry) => ({
          ...entry,
          patient: entry.patient
            ? { displayName: entry.patient.displayName, cnic: maskCnic(entry.patient.cnic) }
            : null,
          witnessName: personName(entry.witnessedByUserId),
          ...(entry.witnessStatement || entry.lateSaleLineId
            ? { recordedByName: personName(entry.recordedByUserId) }
            : {}),
          ...(entry.lateDispatchAt
            ? {
                sentByName: personName(senderByMovement.get(entry.stockMovementId ?? '')),
                recordedByName: personName(entry.recordedByUserId),
              }
            : {}),
        })),
      };
    }),
  reviewMissingControlledSale: safety
    .input(
      z.strictObject({
        branchId: z.string().min(1),
        saleLineId: z.string().min(1),
        reason: z.string().trim().min(1).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { branchId, saleLineId, reason } = input;
      const organizationId = await organizationBranch(ctx, branchId);
      annotateAuditBranch(ctx, branchId);
      return ctx.db.$transaction(async (transaction) => {
        const db = transaction as ScopedDb;
        if (!(await canReviewControlledSale(ctx, db, organizationId, branchId)))
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              'You do not have permission to review missing controlled sales at this branch.',
          });
        const scope = { organizationId, branchId, saleLineId };
        // The review trigger's own rule: whoever opened the bill, added this line or completed it.
        const [lineActor] = await db.$queryRaw<
          { seller: boolean }[]
        >`SELECT pharmacy_is_controlled_sale_seller(${organizationId},${branchId},id,${ctx.session!.user.id}) AS seller FROM pharmacy_sale_lines WHERE "organizationId"=${organizationId} AND "branchId"=${branchId} AND id=${saleLineId} FOR UPDATE`;
        if (lineActor?.seller)
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Another reviewer must review your sale.',
          });
        const previous = await db.pharmacyMissingControlledSaleReview.findFirst({
          where: scope,
          select: { reviewedAt: true },
        });
        if (previous) return previous;
        const [line] = await db.$queryRaw<
          { saleLineId: string }[]
        >`SELECT "saleLineId" FROM pharmacy_missing_controlled_sales WHERE "organizationId"=${organizationId} AND "branchId"=${branchId} AND "saleLineId"=${saleLineId}`;
        if (!line)
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'No outstanding controlled sale found for this line.',
          });
        const reviewer = ctx.session!.user.id;
        const audit = await db.auditLog.create({
          data: {
            organizationId,
            actorId: reviewer,
            source: 'TRPC',
            category: 'PHARMACY',
            operation: 'EXECUTE',
            outcome: 'SUCCESS',
            action: 'pharmacySafety.reviewMissingControlledSale',
            targetType: 'PharmacySaleLine',
            targetId: saleLineId,
            description: 'Reviewed a controlled sale with no register entry',
            metadata: { branchId, reason },
          },
        });
        return db.pharmacyMissingControlledSaleReview.create({
          data: { ...scope, reviewedByUserId: reviewer, reason, auditLogId: audit.id },
          select: { reviewedAt: true },
        });
      });
    }),
  acknowledgeLateSale: safety
    .input(z.strictObject({ branchId: z.string().min(1), saleLineId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const organizationId = await organizationBranch(ctx, input.branchId);
      annotateAuditBranch(ctx, input.branchId);
      return ctx.db.$transaction(async (transaction) => {
        const db = transaction as ScopedDb;
        const userId = ctx.session!.user.id;
        if (!(await canReviewControlledSale(ctx, db, organizationId, input.branchId)))
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You do not have permission to acknowledge late entries at this branch.',
          });
        const [line] = await db.$queryRaw<
          { id: string }[]
        >`SELECT id FROM pharmacy_sale_lines l WHERE l."organizationId"=${organizationId} AND l."branchId"=${input.branchId} AND l.id=${input.saleLineId}
        AND EXISTS (SELECT 1 FROM pharmacy_controlled_register_entries r WHERE r."organizationId"=l."organizationId" AND r."branchId"=l."branchId" AND r."lateSaleLineId"=l.id) FOR UPDATE`;
        if (!line)
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Late entry not found at this branch.',
          });
        const ownEntry = await db.pharmacyControlledRegisterEntry.findFirst({
          where: {
            organizationId,
            branchId: input.branchId,
            lateSaleLineId: line.id,
            OR: [{ recordedByUserId: userId }, { witnessedByUserId: userId }],
          },
          select: { id: true },
        });
        if (ownEntry)
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Another reviewer must acknowledge an entry you recorded or witnessed.',
          });
        const previous = await db.pharmacyLateSaleAcknowledgement.findUnique({
          where: { organizationId_saleLineId: { organizationId, saleLineId: line.id } },
        });
        if (previous) return { acknowledgedAt: previous.acknowledgedAt };
        const audit = await db.auditLog.create({
          data: {
            organizationId,
            actorId: userId,
            source: 'TRPC',
            category: 'PHARMACY',
            operation: 'EXECUTE',
            outcome: 'SUCCESS',
            action: 'pharmacySafety.acknowledgeLateSale',
            targetType: 'PharmacySaleLine',
            targetId: line.id,
            description: 'Acknowledged a late controlled sale entry',
            metadata: { branchId: input.branchId },
          },
        });
        return db.pharmacyLateSaleAcknowledgement.create({
          data: {
            organizationId,
            branchId: input.branchId,
            saleLineId: line.id,
            acknowledgedByUserId: userId,
            auditLogId: audit.id,
          },
          select: { acknowledgedAt: true },
        });
      });
    }),
  recordCorrection: safety
    .input(
      z
        .object({
          branchId: z.string().min(1),
          correctsEntryId: z.string().min(1),
          correctionReason: z.string().trim().min(3).max(500),
          quantityCanonicalUnits: z.number().int().positive(),
          staffProfileId: z.string().min(1),
          pin: z.string().regex(/^\d{4,8}$/),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = await organizationBranch(ctx, input.branchId);
      const actorId = ctx.session!.user.id;
      try {
        return await ctx.db.$transaction(async (tx) => {
          const db = tx as ScopedDb;
          await db.$queryRaw`SELECT id FROM restaurant_operator_credentials WHERE "organizationId"=${organizationId} AND "staffProfileId"=${input.staffProfileId} AND type='PIN' AND "revokedAt" IS NULL AND "deviceId" IS NULL FOR UPDATE`;
          const credential = await db.restaurantOperatorCredential.findFirst({
            where: {
              organizationId,
              staffProfileId: input.staffProfileId,
              type: 'PIN',
              revokedAt: null,
              deviceId: null,
            },
            include: { staffProfile: { include: { user: true } } },
          });
          const pharmacist = credential?.staffProfile.user;
          const now = new Date();
          const eligible =
            credential &&
            credential.staffProfile.status === 'ACTIVE' &&
            pharmacist &&
            pharmacist.organizationId === organizationId &&
            pharmacist.status === 'ACTIVE' &&
            pharmacist.id !== actorId &&
            !isLockedOut(credential, now) &&
            (await can(pharmacist, 'pharmacy:dispense', undefined, { db, now }));
          if (!eligible || !credential || !pharmacist) {
            return { blocked: 'A different qualified person must enter their PIN.' };
          }
          if (
            !(await verifyApprovalSecret(db, {
              organizationId,
              approverUserId: pharmacist.id,
              credentialHash: credential.credentialHash,
              secret: input.pin,
              action: 'pharmacySafety.recordCorrection',
              approverRight: 'pharmacy:dispense',
              requestedById: actorId,
              now,
            }))
          ) {
            await db.restaurantOperatorCredential.update({
              where: { id: credential.id },
              data: registerFailedAttempt(credential, now),
            });
            return { blocked: 'A different qualified person must enter their PIN.' };
          }
          await db.restaurantOperatorCredential.update({
            where: { id: credential.id },
            data: clearLockout(),
          });
          return appendControlledCorrection(db, {
            organizationId,
            branchId: input.branchId,
            correctsEntryId: input.correctsEntryId,
            correctionReason: input.correctionReason,
            quantityCanonicalUnits: input.quantityCanonicalUnits,
            recordedByUserId: actorId,
            witnessedByUserId: pharmacist.id,
            signatureRef: `pin:${pharmacist.id}`,
          });
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'NOT_FOUND') {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'That register entry is not on this branch.',
          });
        }
        if (error instanceof Error && error.message === 'BALANCE') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'That correction would make the balance negative.',
          });
        }
        if (error instanceof Error && error.message === 'CAP') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'That correction is larger than the original quantity.',
          });
        }
        if (error instanceof Error && error.message === 'ALREADY_CORRECTED') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'That register entry has already been corrected.',
          });
        }
        if (error instanceof Error && error.message === 'STOCK') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'That correction does not match the stock on hand.',
          });
        }
        if (error instanceof Error && error.message === 'CONFLICT') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'That register serial is already on this branch.',
          });
        }
        throw error;
      }
    }),
  createInspectionPack: safety
    .input(z.object({ branchId: z.string().min(1), from: z.date(), to: z.date() }).strict())
    .query(async ({ ctx, input }) => {
      if (input.from > input.to)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Inspection pack start must not follow its end.',
        });
      // The pack exports the branch's registers and records: the same branch
      // scope as every other safety read applies before any of it is built.
      await organizationBranch(ctx, input.branchId);
      const manifest = await createInspectionPack(ctx.db, input);
      annotateAudit(ctx, {
        category: 'PHARMACY_SAFETY',
        operation: 'READ',
        action: 'pharmacy.inspectionPack.export',
        targetType: 'PharmacyBranch',
        targetId: input.branchId,
        skipInput: true,
        metadata: { sensitiveExport: true, manifestSha256: manifest.manifestSha256 },
      });
      return manifest;
    }),
  installSopLibrary: safety.mutation(({ ctx }) => {
    const organizationId = ctx.entitlements?.organizationId;
    if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
    return installPharmacySopLibrary(ctx.db, { organizationId });
  }),
  setRetentionClass: safety
    .input(
      z
        .object({
          id: z.string().min(1),
          recordClass: z.enum(['PRESCRIPTION', 'CONTROLLED_REGISTER', 'FISCAL', 'AUDIT']),
          retentionDays: z
            .number()
            .int()
            .positive()
            .max(MAX_RETENTION_DAYS, 'A retention period cannot exceed 100 years (36525 days).'),
          effectiveFrom: z.date(),
          reason: z.string().trim().min(1),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      // DEV-96: a retention period may only ever be lengthened. The database
      // resolves the longest row of a class, so a shorter row would be ignored
      // anyway; refusing it here keeps the owner from believing it took effect.
      const longest = await ctx.db.pharmacyRetentionClass.aggregate({
        where: { organizationId, recordClass: input.recordClass },
        _max: { retentionDays: true },
      });
      const previousDays = longest._max.retentionDays ?? null;
      if (previousDays !== null && input.retentionDays < previousDays) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `A retention period can only be lengthened: ${input.recordClass} is already ${previousDays} days.`,
        });
      }
      const row = await ctx.db.pharmacyRetentionClass.create({
        data: { ...input, createdByUserId: ctx.session!.user.id },
      });
      annotateAudit(ctx, {
        category: 'PHARMACY_SAFETY',
        operation: 'CREATE',
        action: 'pharmacy.retentionClass.set',
        targetType: 'PharmacyRetentionClass',
        targetId: row.id,
        metadata: {
          recordClass: input.recordClass,
          previousDays,
          retentionDays: input.retentionDays,
          effectiveFrom: input.effectiveFrom.toISOString(),
        },
      });
      return row;
    }),
  recordLegalHold: safety
    .input(
      z
        .object({
          id: z.string().min(1),
          holdKey: z.string().trim().min(1),
          recordClass: z.enum(['PRESCRIPTION', 'CONTROLLED_REGISTER', 'FISCAL', 'AUDIT']),
          recordId: z.string().min(1),
          kind: z.enum(['PLACED', 'RELEASED']),
          reason: z.string().trim().min(1),
        })
        .strict()
    )
    .mutation(({ ctx, input }) =>
      ctx.db.pharmacyLegalHoldEvent.create({
        data: { ...input, actorUserId: ctx.session!.user.id },
      })
    ),
  legalHoldStatus: safety
    .input(
      z
        .object({
          recordClass: z.enum(['PRESCRIPTION', 'CONTROLLED_REGISTER', 'FISCAL', 'AUDIT']),
          recordId: z.string().min(1),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const holdKeys = await activeLegalHoldKeys(ctx.db, input.recordClass, input.recordId);
      return { held: holdKeys.length > 0, holdKeys };
    }),
  approveRegisterIncident: safety
    .input(z.object({ incidentId: z.string().min(1), reason: z.string().trim().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      // DEV-913: the incident's branch goes on the audit entry.
      const incident = await ctx.db.pharmacyRegisterIncident.findFirst({
        where: { id: input.incidentId },
        select: { branchId: true },
      });
      annotateAuditBranch(ctx, incident?.branchId);
      return ctx.db.pharmacyRegisterIncidentApproval.create({
        data: { ...input, approvedByUserId: ctx.session!.user.id },
      });
    }),
});
