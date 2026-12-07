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

/**
 * Informational note stored on a posted receipt line (in its existing warning list) when the
 * purchase order's minimum shelf-life could not be compared because the line has no expiry.
 */
export const UNTRACKED_SHELF_LIFE_NOT_CHECKED = 'UNTRACKED_SHELF_LIFE_NOT_CHECKED';

export const UNTRACKED_STOCK_LABEL = 'Untracked stock (no batch or expiry)';

/** UNIT/leaf < STRIP < BOX = PACK < CARTON. */
const LEVEL_RANK: Readonly<Record<string, number>> = { STRIP: 1, BOX: 2, PACK: 2, CARTON: 3 };
const BOX_RANK = LEVEL_RANK.BOX!;

/** Rank of a stored pack level label; any label outside the container levels is a base unit. */
export function packLevelRank(level: string): number {
  return LEVEL_RANK[level] ?? 0;
}

/**
 * Only these stored labels are known to sit below box level: STRIP and the base-unit leaf UNIT.
 * Any other label (an imported BOTTLE, VIAL, SACHET ...) is unknown and never eligible.
 */
const SUB_BOX_LEVEL_LABELS: ReadonlySet<string> = new Set(['STRIP', 'UNIT']);

export function isKnownSubBoxLevel(level: string): boolean {
  return SUB_BOX_LEVEL_LABELS.has(level);
}

export type UntrackedEligibility =
  | { eligible: true }
  | {
      eligible: false;
      reason: 'PACK_LEVEL_NOT_FOUND' | 'TOP_LEVEL' | 'BOX_OR_ABOVE' | 'UNKNOWN_LEVEL';
    };

/**
 * The instant at which a pack level's own hierarchy version is in force for a line: `at` when it
 * falls inside the version's window, else the nearest instant inside it. A line drafted on a
 * version that is later revised keeps being judged against the version it was drafted on.
 */
export function packVersionEffectiveAt(
  version: { effectiveFrom: Date; effectiveTo?: Date | null },
  at: Date
): Date {
  if (at.getTime() < version.effectiveFrom.getTime()) return version.effectiveFrom;
  if (version.effectiveTo && at.getTime() >= version.effectiveTo.getTime()) {
    return new Date(version.effectiveTo.getTime() - 1);
  }
  return at;
}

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
  if (!isKnownSubBoxLevel(selected.level)) return { eligible: false, reason: 'UNKNOWN_LEVEL' };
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
  // Judge the line against the pack version it was drafted on, even if that version was since
  // revised or has not started yet (as tracked lines resolve theirs).
  const selected = levels.find((level) => level.id === pack.id);
  const effectiveAt = selected ? packVersionEffectiveAt(selected, at) : at;
  const outcome = untrackedEligibility(levels, pack.id, effectiveAt);
  if (!outcome.eligible) throw new PharmacyReceivingError('UNTRACKED_NOT_ELIGIBLE');
}
