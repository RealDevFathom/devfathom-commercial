/**
 * UR1 — receiving stock below box level without a batch or an expiry.
 *
 * Owner decision: the pharmacy is encouraged to buy at box level at least, but is never
 * restricted. A loose strip or loose unit may be received with no batch and no expiry; only a
 * shelf is assigned. No medicine class is excluded (controlled, cold-chain and the rest keep
 * their own rules). The choice is explicit and acknowledged, never inferred from a blank batch.
 */
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { effectivePackLevels, type PackLevelNode } from './pack-conversion';
import { PharmacyReceivingError } from './receiving';

/** The plain-language disclaimer shown on the bench and recorded as acknowledged. */
export const UNTRACKED_RECEIPT_DISCLAIMER =
  'Batch and expiry will not be recorded for this stock. A recall or an expiry alert cannot ' +
  'single these packs out, so staff must check this stock by hand. Buying by the box is recommended.';

export const UNTRACKED_STOCK_LABEL = 'Untracked stock (no batch or expiry)';

/** UNIT/leaf < STRIP < BOX = PACK < CARTON. */
const LEVEL_RANK: Readonly<Record<string, number>> = { STRIP: 1, BOX: 2, PACK: 2, CARTON: 3 };
const BOX_RANK = LEVEL_RANK.BOX!;

/** Rank of a stored pack level label; any label outside the container levels is a base unit. */
export function packLevelRank(level: string): number {
  return LEVEL_RANK[level] ?? 0;
}

export type UntrackedEligibility =
  | { eligible: true }
  | { eligible: false; reason: 'PACK_LEVEL_NOT_FOUND' | 'TOP_LEVEL' | 'BOX_OR_ABOVE' };

/**
 * A line may be untracked only when its pack level has an effective parent AND ranks below BOX.
 * A top-level strip, bottle, vial or tube has no parent and stays tracked.
 */
export function untrackedEligibility(
  levels: readonly Pick<
    PackLevelNode,
    'id' | 'level' | 'parentPackLevelId' | 'effectiveFrom' | 'effectiveTo' | 'versionGroupId'
  >[],
  packLevelId: string,
  at: Date
): UntrackedEligibility {
  const effective = effectivePackLevels(levels, at);
  const selected = effective.find((level) => level.id === packLevelId);
  if (!selected) return { eligible: false, reason: 'PACK_LEVEL_NOT_FOUND' };
  const hasParent =
    selected.parentPackLevelId !== null &&
    effective.some((level) => level.id === selected.parentPackLevelId);
  if (!hasParent) return { eligible: false, reason: 'TOP_LEVEL' };
  if (packLevelRank(selected.level) >= BOX_RANK) return { eligible: false, reason: 'BOX_OR_ABOVE' };
  return { eligible: true };
}

/**
 * Server-side gate, run at draft and again at posting: the line's pack level must be eligible
 * and the line must carry its acknowledgement and no batch, expiry or serialized GS1 identity.
 * Tracked lines are not touched by it.
 */
export async function assertUntrackedLineAllowed(
  db: ScopedDb,
  organizationId: string,
  line: {
    medicineId: string;
    packLevelId: string;
    batchNumber?: string | null;
    printedExpiry?: Date | null;
    serialNumber?: string | null;
    gs1Payload?: string | null;
    acknowledgedById?: string | null;
    acknowledgedAt?: Date | null;
  },
  at: Date
): Promise<void> {
  if (!line.acknowledgedById || !line.acknowledgedAt) {
    throw new PharmacyReceivingError('UNTRACKED_ACKNOWLEDGEMENT_REQUIRED');
  }
  if (line.batchNumber || line.printedExpiry)
    throw new PharmacyReceivingError('UNTRACKED_WITH_BATCH');
  if (line.serialNumber || line.gs1Payload)
    throw new PharmacyReceivingError('UNTRACKED_SERIALIZED');
  const pack = await db.packLevel.findFirst({
    where: {
      id: line.packLevelId,
      organizationId,
      presentation: { organizationId, medicineId: line.medicineId },
    },
    select: { id: true, presentationId: true, effectiveFrom: true },
  });
  if (!pack) throw new PharmacyReceivingError('MISSING_PACK_CONVERSION');
  const levels = await db.packLevel.findMany({
    where: { organizationId, presentationId: pack.presentationId },
    select: {
      id: true,
      level: true,
      parentPackLevelId: true,
      effectiveFrom: true,
      effectiveTo: true,
      versionGroupId: true,
    },
  });
  // A level whose version has been superseded keeps the conversion it carried (as receiving does).
  const selected = levels.find((level) => level.id === pack.id);
  const effectiveAt =
    selected && selected.effectiveFrom.getTime() > at.getTime() ? selected.effectiveFrom : at;
  const outcome = untrackedEligibility(levels, pack.id, effectiveAt);
  if (!outcome.eligible) throw new PharmacyReceivingError('UNTRACKED_NOT_ELIGIBLE');
}
