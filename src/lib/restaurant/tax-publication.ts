import { TRPCError } from '@trpc/server';

import type { Prisma } from '@/generated/prisma/client';

export type PublishTaxRule = {
  ruleCode: string;
  paymentCategory: 'CASH' | 'CARD' | 'OTHER';
  rate: string;
  priceMode: 'EXCLUSIVE' | 'INCLUSIVE';
};

export type PublishTaxProfile = {
  organizationId: string;
  branchId: string;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
  approvalReference: string;
  idempotencyKey: string;
  payloadHash: string;
  source: {
    authorityCode: string;
    documentTitle: string;
    sourceUrl: string;
    contentHash: string;
    retrievedAt: Date;
  };
  rules: PublishTaxRule[];
  presetId?: string;
  eligibilityEvidence: Prisma.InputJsonValue;
  profileName?: string;
  jurisdictionCode?: string;
  priceMode?: 'EXCLUSIVE' | 'INCLUSIVE';
  evidenceKind?: string;
  replaceOpenProfile?: boolean;
};

async function lockBranchAndFindReplay(tx: Prisma.TransactionClient, input: PublishTaxProfile) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.organizationId}:${input.branchId}`}, 0))`;

  const replay = await tx.restaurantTaxProfileVersion.findUnique({
    where: {
      organizationId_activationIdempotencyKey: {
        organizationId: input.organizationId,
        activationIdempotencyKey: input.idempotencyKey,
      },
    },
    include: { rules: true },
  });
  if (!replay) return null;
  return replay.activationPayloadHash === input.payloadHash
    ? ({ kind: 'replay' as const, profile: replay } as const)
    : ({ kind: 'idempotency-conflict' as const } as const);
}

/** Only the synthetic history bootstrap can initialize a historical first version. */
export async function initializeDemoTaxProfile(
  tx: Prisma.TransactionClient,
  input: Omit<PublishTaxProfile, 'replaceOpenProfile' | 'effectiveTo' | 'presetId'>
) {
  const demo = await tx.organization.findFirst({
    where: { id: input.organizationId, isDemo: true },
    select: { id: true },
  });
  const branch =
    demo &&
    (await tx.restaurantBranch.findFirst({
      where: { id: input.branchId, organizationId: input.organizationId, active: true },
      select: { id: true },
    }));
  if (!branch)
    throw new Error('Historical initialization requires an active branch in the demo tenant.');
  const replay = await lockBranchAndFindReplay(tx, input);
  if (replay) {
    if (
      replay.kind === 'replay' &&
      (replay.profile.branchId !== branch.id || replay.profile.versionNumber !== 1)
    )
      return { kind: 'idempotency-conflict' as const };
    return replay;
  }
  const existing = await tx.restaurantTaxProfileVersion.findFirst({
    where: { organizationId: input.organizationId, branchId: branch.id },
    select: { id: true },
  });
  if (existing) return { kind: 'occupied' as const };
  return createTaxProfile(tx, input, 1);
}

/** Shared, lock-serialized publication path for curated and customer-supplied profiles. */
export async function publishTaxProfile(tx: Prisma.TransactionClient, input: PublishTaxProfile) {
  const replay = await lockBranchAndFindReplay(tx, input);
  if (replay) return replay;
  if (input.effectiveFrom < new Date()) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'The selected start is already past. Choose tomorrow or a later date in the branch’s time zone.',
    });
  }
  if (input.effectiveTo && input.effectiveTo <= input.effectiveFrom) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The end date must be after the start date.',
    });
  }

  const current = await tx.restaurantTaxProfileVersion.findFirst({
    where: {
      branchId: input.branchId,
      status: 'PUBLISHED',
      effectiveFrom: { lt: input.effectiveFrom },
      effectiveTo: null,
    },
    include: { rules: true },
  });
  if (current && !input.replaceOpenProfile) return { kind: 'occupied' as const };

  const overlap = await tx.restaurantTaxProfileVersion.findFirst({
    where: {
      ...(current ? { id: { not: current.id } } : {}),
      branchId: input.branchId,
      status: 'PUBLISHED',
      effectiveFrom: { lt: input.effectiveTo ?? new Date('9999-12-31T23:59:59.999Z') },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: input.effectiveFrom } }],
    },
    select: { id: true },
  });
  if (overlap) return { kind: 'occupied' as const };

  if (current) {
    await tx.restaurantTaxRuleVersion.updateMany({
      where: { profileVersionId: current.id, effectiveTo: null },
      data: { effectiveTo: input.effectiveFrom },
    });
    await tx.restaurantTaxProfileVersion.update({
      where: { id: current.id },
      data: { effectiveTo: input.effectiveFrom },
    });
  }

  const latest = await tx.restaurantTaxProfileVersion.findFirst({
    where: { branchId: input.branchId },
    orderBy: { versionNumber: 'desc' },
    select: { versionNumber: true },
  });
  return createTaxProfile(tx, input, (latest?.versionNumber ?? 0) + 1);
}

async function createTaxProfile(
  tx: Prisma.TransactionClient,
  input: PublishTaxProfile,
  versionNumber: number
) {
  const source = await tx.restaurantTaxOfficialSource.upsert({
    where: {
      organizationId_contentHash: {
        organizationId: input.organizationId,
        contentHash: input.source.contentHash,
      },
    },
    update: {},
    create: input.source,
  });
  const now = new Date();
  const profile = await tx.restaurantTaxProfileVersion.create({
    data: {
      branchId: input.branchId,
      versionNumber,
      status: 'PUBLISHED',
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      approvalReference: input.approvalReference,
      approvedAt: now,
      publishedAt: now,
      presetId: input.presetId,
      activationIdempotencyKey: input.idempotencyKey,
      activationPayloadHash: input.payloadHash,
      eligibilityEvidence: input.eligibilityEvidence,
      profileName: input.profileName,
      jurisdictionCode: input.jurisdictionCode,
      priceMode: input.priceMode,
      evidenceKind: input.evidenceKind,
      rules: {
        create: input.rules.map((rule) => ({
          ...rule,
          officialSourceId: source.id,
          status: 'PUBLISHED' as const,
          effectiveFrom: input.effectiveFrom,
          effectiveTo: input.effectiveTo,
          approvalReference: input.approvalReference,
          approvedAt: now,
          publishedAt: now,
        })),
      },
    },
    include: { rules: true },
  });
  return { kind: 'created' as const, profile };
}
