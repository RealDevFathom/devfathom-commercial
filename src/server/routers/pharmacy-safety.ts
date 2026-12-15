import { can, subjectFromSession } from '@/lib/abac';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { annotateAudit, recordAudit } from '@/server/audit';
import { annotateAuditBranch } from '@/server/audit-branch';
import {
  appendControlledCorrection,
  assignedRegisterBranchIds,
  listControlledPinWitnesses,
} from '@/lib/pharmacy/controlled-register';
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
import { isAdmittedBranch } from '@/lib/pharmacy/branch-admission';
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

const safety = capabilityProcedure('pharmacy:safety');

const LEGAL_HOLD_TARGET_MISSING = 'No record of that class with this id exists in this workspace.';

/**
 * R29.3: whether `recordId` is a record of `recordClass` in this tenant, and, for
 * a record that belongs to a branch (register entries, sales), the branch the
 * caller must be admitted to. Prescriptions and audit rows carry no branch.
 */
async function legalHoldTarget(
  db: ScopedDb,
  organizationId: string,
  recordClass: 'PRESCRIPTION' | 'CONTROLLED_REGISTER' | 'FISCAL' | 'AUDIT',
  recordId: string
): Promise<{ exists: boolean; branchId: string | null }> {
  const query = { where: { organizationId, id: recordId }, select: { id: true } } as const;
  const branched = { ...query, select: { id: true, branchId: true } } as const;
  switch (recordClass) {
    case 'PRESCRIPTION':
      return { exists: (await db.prescription.findFirst(query)) !== null, branchId: null };
    case 'CONTROLLED_REGISTER': {
      const row = await db.pharmacyControlledRegisterEntry.findFirst(branched);
      return { exists: row !== null, branchId: row?.branchId ?? null };
    }
    case 'FISCAL': {
      const row = await db.pharmacySale.findFirst(branched);
      return { exists: row !== null, branchId: row?.branchId ?? null };
    }
    case 'AUDIT':
      return { exists: (await db.auditLog.findFirst(query)) !== null, branchId: null };
  }
}

/** A record of a branch the caller is not admitted to is treated as absent. */
async function visibleLegalHoldTarget(
  db: ScopedDb,
  organizationId: string,
  actorId: string,
  recordClass: 'PRESCRIPTION' | 'CONTROLLED_REGISTER' | 'FISCAL' | 'AUDIT',
  recordId: string
): Promise<boolean> {
  const target = await legalHoldTarget(db, organizationId, recordClass, recordId);
  if (!target.exists) return false;
  if (target.branchId === null) return true;
  return isAdmittedBranch(db, { organizationId, actorId }, target.branchId);
}
type LegalHoldInput = {
  holdKey: string;
  recordClass: 'PRESCRIPTION' | 'CONTROLLED_REGISTER' | 'FISCAL' | 'AUDIT';
  recordId: string;
  kind: 'PLACED' | 'RELEASED';
  reason: string;
};

/**
 * Appends a legal-hold event unless it repeats the latest event of the same hold. Call it
 * inside a transaction: the advisory lock serialises writers of one hold, so two identical
 * concurrent requests cannot both pass the lookup and each insert a row.
 */
export async function appendLegalHoldEvent(
  tx: ScopedDb,
  organizationId: string,
  actorUserId: string,
  input: LegalHoldInput
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`pharmacy-legal-hold:${organizationId}:${input.recordClass}:${input.recordId}:${input.holdKey}`}, 0))`;
  // An identical repeat of the latest event for this hold returns it, not a second row.
  const latest = await tx.pharmacyLegalHoldEvent.findFirst({
    where: {
      organizationId,
      holdKey: input.holdKey,
      recordClass: input.recordClass,
      recordId: input.recordId,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  if (latest && latest.kind === input.kind && latest.reason === input.reason) return latest;
  return tx.pharmacyLegalHoldEvent.create({ data: { ...input, actorUserId } });
}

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
  controlledPharmacists: protectedProcedure.query(async ({ ctx }) => {
    const actor = subjectFromSession(ctx.session!.user);
    if (
      !(await can(actor, 'pharmacy:safety', undefined, { db: ctx.db })) &&
      !(await can(actor, 'pharmacy:dispense', undefined, { db: ctx.db }))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN' });
    }
    const organizationId = ctx.entitlements?.organizationId;
    if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
    return listControlledPinWitnesses(ctx.db, organizationId, actor.id);
  }),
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
            ...lateEntries.map((entry) => entry.recordedByUserId),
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
      return {
        provinceName: provinceName(profile?.provinceCode ?? branch.provinceCode),
        pendingLegalReview: ruleSet ? rulesPendingLegalReview(ruleSet) : false,
        entries: entries.map((entry) => ({
          ...entry,
          patient: entry.patient
            ? { displayName: entry.patient.displayName, cnic: maskCnic(entry.patient.cnic) }
            : null,
          witnessName: personName(entry.witnessedByUserId),
          ...(entry.lateDispatchAt
            ? {
                sentByName: personName(senderByMovement.get(entry.stockMovementId ?? '')),
                recordedByName: personName(entry.recordedByUserId),
              }
            : {}),
        })),
      };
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
              approvalPinMustChange: credential.approvalPinMustChange,
              deviceBound: credential.deviceId != null,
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
        // R29.2: the row id is generated by the server, never chosen by the client.
        .object({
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
      const user = ctx.session!.user;
      // R29.6: the retention class row (what enforcement reads) and its history
      // row are written in one transaction, so neither can exist without the
      // other. A per-class lock keeps `previousDays` exact under concurrency.
      const { row, previousDays } = await ctx.db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`pharmacy-retention-class:${organizationId}:${input.recordClass}`}, 0))`;
        // DEV-96: a retention period may only ever be lengthened. The database
        // resolves the longest row of a class, so a shorter row would be ignored
        // anyway; refusing it here keeps the owner from believing it took effect.
        const longest = await tx.pharmacyRetentionClass.aggregate({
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
        const row = await tx.pharmacyRetentionClass.create({
          data: { ...input, createdByUserId: user.id },
        });
        await recordAudit(
          {
            organizationId,
            actorType: 'USER',
            actorId: user.id,
            actorName: user.name ?? null,
            actorEmail: user.email ?? null,
            actorRole: user.role ?? null,
            source: 'TRPC',
            category: 'PHARMACY_SAFETY',
            operation: 'CREATE',
            action: 'pharmacy.retentionClass.history',
            description: `Retention period for ${input.recordClass} set to ${input.retentionDays} days.`,
            targetType: 'PharmacyRetentionClass',
            targetId: row.id,
            metadata: {
              recordClass: input.recordClass,
              previousDays,
              retentionDays: input.retentionDays,
              effectiveFrom: input.effectiveFrom.toISOString(),
              reason: input.reason,
              // A support session may set retention: name the operator behind it.
              ...(user.isSupportSession
                ? {
                    supportSessionId: user.supportSessionId ?? null,
                    platformUserId: user.platformUserId ?? null,
                    actingAsTenantUserId: user.id,
                  }
                : {}),
            },
            path: 'pharmacySafety.setRetentionClass',
          },
          tx as unknown as ScopedDb
        );
        return { row, previousDays };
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
        // R29.2: the event id is generated by the server, never chosen by the client.
        .object({
          holdKey: z.string().trim().min(1),
          recordClass: z.enum(['PRESCRIPTION', 'CONTROLLED_REGISTER', 'FISCAL', 'AUDIT']),
          recordId: z.string().min(1),
          kind: z.enum(['PLACED', 'RELEASED']),
          reason: z.string().trim().min(1),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      // R29.3: a hold on nothing gives false assurance. The record must exist in
      // this workspace and in the stated class; a missing id and another
      // tenant's id get the same answer, so the refusal reveals nothing.
      return ctx.db.$transaction(async (tx) => {
        const scoped = tx as unknown as ScopedDb;
        if (
          !(await visibleLegalHoldTarget(
            scoped,
            organizationId,
            ctx.session!.user.id,
            input.recordClass,
            input.recordId
          ))
        ) {
          throw new TRPCError({ code: 'NOT_FOUND', message: LEGAL_HOLD_TARGET_MISSING });
        }
        return appendLegalHoldEvent(scoped, organizationId, ctx.session!.user.id, input);
      });
    }),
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
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      if (
        !(await visibleLegalHoldTarget(
          ctx.db,
          organizationId,
          ctx.session!.user.id,
          input.recordClass,
          input.recordId
        ))
      ) {
        return { held: false, holdKeys: [] as string[] };
      }
      const holdKeys = await activeLegalHoldKeys(ctx.db, input.recordClass, input.recordId);
      return { held: holdKeys.length > 0, holdKeys };
    }),
  approveRegisterIncident: safety
    .input(z.object({ incidentId: z.string().min(1), reason: z.string().trim().min(1) }).strict())
    .mutation(async ({ ctx, input }) => {
      // DEV-913: the incident's branch goes on the audit entry.
      const organizationId = ctx.entitlements?.organizationId;
      if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      const incident = await ctx.db.pharmacyRegisterIncident.findFirst({
        where: { id: input.incidentId, organizationId },
        select: { branchId: true },
      });
      // An incident of a branch the member is not admitted to answers as a missing one.
      if (
        !incident ||
        !(await isAdmittedBranch(
          ctx.db,
          { organizationId, actorId: ctx.session!.user.id },
          incident.branchId
        ))
      ) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'No such register incident.' });
      }
      annotateAuditBranch(ctx, incident.branchId);
      return ctx.db.pharmacyRegisterIncidentApproval.create({
        data: { ...input, approvedByUserId: ctx.session!.user.id },
      });
    }),
});
