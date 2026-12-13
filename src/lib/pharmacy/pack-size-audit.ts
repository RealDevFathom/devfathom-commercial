/**
 * T3d — pure comparison functions behind `scripts/pharmacy-pack-size-audit.ts`.
 *
 * Two readers resolve "how many canonical units are in this pack": the counter
 * (`salePackUnits`, counter-pricing) and receiving (`packConversions`,
 * pack-conversion). A lot freezes its own `unitsPerPack` at receipt. This module
 * only compares those numbers and finds prices that round to zero; it never
 * corrects anything and has no database access.
 */

import {
  lotSaleUnitOptions,
  markUnsellableSaleUnits,
  saleUnitOptions,
  type SaleUnitOption,
} from './counter-pricing';
import { isEffective, lotPackSizeToday, packUnitsToday } from './pack-conversion';

export type AuditPackLevel = {
  id: string;
  presentationId: string;
  versionGroupId: string;
  level: string;
  unitsPerParent: number;
  parentPackLevelId: string | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
};

export type AuditLot = {
  lotId: string;
  branchId: string;
  packLevelId: string;
  batchNumber: string | null;
  unitsPerPack: number;
  onHandUnits: number;
};

export type PackSizeFinding = {
  packLevelId: string;
  presentationId: string;
  level: string;
  /** Size the counter would use; null when it cannot derive one. */
  counterUnits: number | null;
  /** Size receiving resolves today; null when the level is not effective. */
  receivingUnits: number | null;
  lotId: string | null;
  branchId: string | null;
  batchNumber: string | null;
  /** The lot's frozen size; null on a pack row. */
  lotUnitsPerPack: number | null;
  onHandUnits: number | null;
  reasons: ('COUNTER_VS_RECEIVING' | 'LOT_VS_TODAY')[];
};

function toSaleLevels(levels: readonly AuditPackLevel[]) {
  return levels.map((l) => ({
    id: l.id,
    level: l.level,
    parentPackLevelId: l.parentPackLevelId,
    unitsPerParent: l.unitsPerParent,
    versionGroupId: l.versionGroupId,
    effectiveFrom: l.effectiveFrom,
    effectiveTo: l.effectiveTo,
  }));
}

/** The effective version of a level: itself, or its successor in the same version group. */
function effectiveLevelFor(
  levels: readonly AuditPackLevel[],
  id: string,
  at: Date
): AuditPackLevel | null {
  const own = levels.find((l) => l.id === id);
  if (!own) return null;
  if (isEffective(own, at)) return own;
  return (
    levels.find(
      (l) =>
        l.presentationId === own.presentationId &&
        l.versionGroupId === own.versionGroupId &&
        isEffective(l, at)
    ) ?? null
  );
}

/** The levels of the presentation `packLevelId` belongs to. */
function presentationLevels(levels: readonly AuditPackLevel[], packLevelId: string) {
  const target = levels.find((x) => x.id === packLevelId);
  return target === undefined
    ? []
    : levels.filter((l) => l.presentationId === target.presentationId);
}

/** What the counter and receiving each say about one pack level today. */
export function resolvePackSizes(
  levels: readonly AuditPackLevel[],
  packLevelId: string,
  at: Date
): { counterUnits: number | null; receivingUnits: number | null } {
  return packUnitsToday(presentationLevels(levels, packLevelId), packLevelId, at);
}

/**
 * Section 1: every effective pack where counter and receiving disagree, and every
 * lot whose frozen size differs from either of today's resolved sizes.
 */
export function findPackSizeMismatches(input: {
  levels: readonly AuditPackLevel[];
  lots: readonly AuditLot[];
  at: Date;
}): PackSizeFinding[] {
  const { levels, lots, at } = input;
  const findings: PackSizeFinding[] = [];
  // Only sealed top-level packs are listed as packs: an inner level (strip, unit) is
  // never received as a pack, and the two readers count it from different ends.
  const effectiveLevels = levels.filter((l) => isEffective(l, at));
  const effectiveIds = new Set(effectiveLevels.map((l) => l.id));
  const topLevels = effectiveLevels.filter(
    (l) => l.parentPackLevelId === null || !effectiveIds.has(l.parentPackLevelId)
  );
  for (const level of topLevels) {
    const { counterUnits, receivingUnits } = resolvePackSizes(levels, level.id, at);
    if (counterUnits !== receivingUnits) {
      findings.push({
        packLevelId: level.id,
        presentationId: level.presentationId,
        level: level.level,
        counterUnits,
        receivingUnits,
        lotId: null,
        branchId: null,
        batchNumber: null,
        lotUnitsPerPack: null,
        onHandUnits: null,
        reasons: ['COUNTER_VS_RECEIVING'],
      });
    }
  }
  for (const lot of lots) {
    // The same check the counter and the sale allocator refuse a mis-sized lot by.
    const today = lotPackSizeToday({
      packLevels: presentationLevels(levels, lot.packLevelId),
      packLevelId: lot.packLevelId,
      unitsPerPack: lot.unitsPerPack,
      at,
    });
    const level =
      levels.find((l) => l.id === today.effectivePackLevelId) ??
      levels.find((l) => l.id === lot.packLevelId);
    if (!level) continue;
    const { counterUnits, receivingUnits } = today;
    const reasons: PackSizeFinding['reasons'] = [];
    if (counterUnits !== receivingUnits) reasons.push('COUNTER_VS_RECEIVING');
    // Mis-sized (sold only as its sealed pack), or a level a reader cannot size today.
    if (today.misSized || counterUnits === null || receivingUnits === null) {
      reasons.push('LOT_VS_TODAY');
    }
    if (reasons.length === 0) continue;
    findings.push({
      packLevelId: lot.packLevelId,
      presentationId: level.presentationId,
      level: level.level,
      counterUnits,
      receivingUnits,
      lotId: lot.lotId,
      branchId: lot.branchId,
      batchNumber: lot.batchNumber,
      lotUnitsPerPack: lot.unitsPerPack,
      onHandUnits: lot.onHandUnits,
      reasons,
    });
  }
  return findings;
}

export type AuditPriceRow = {
  source: 'PRINTED_MRP_RULE' | 'PACK_PRICE';
  id: string;
  packLevelId: string;
  /** Rule batch reference, or the branch a pack price is for (null = organisation-wide). */
  scope: string | null;
  field: 'printedMrpMinor' | 'mrpMinor' | 'sellingPriceMinor';
  /** Price of one whole pack, integer paisa. */
  packPriceMinor: number;
  roundingIncrementMinor: number;
};

export type ZeroPriceFinding = AuditPriceRow & {
  packUnits: number | null;
  /** The sale units whose price would be zero, e.g. `UNIT (1 per sale unit)`. */
  zeroUnits: string[];
};

/** The sale units a pack of `packUnits` offers, preferring its full hierarchy. */
function auditSaleUnits(
  levels: readonly AuditPackLevel[],
  level: AuditPackLevel,
  packUnits: number,
  at: Date
): SaleUnitOption[] {
  try {
    return saleUnitOptions({
      packLevels: toSaleLevels(levels.filter((l) => isEffective(l, at))),
      rootPackLevelId: level.id,
      unitsPerPack: packUnits,
    });
  } catch {
    return lotSaleUnitOptions({
      packLevelId: level.id,
      levelLabel: level.level,
      unitsPerPack: packUnits,
    });
  }
}

/**
 * Section 2: price rows where one or more sale units would be free — the same
 * refusal the counter applies (`markUnsellableSaleUnits` over `priceFromLot`).
 */
export function findZeroPriceRows(input: {
  levels: readonly AuditPackLevel[];
  prices: readonly AuditPriceRow[];
  at: Date;
}): ZeroPriceFinding[] {
  const { levels, prices, at } = input;
  const findings: ZeroPriceFinding[] = [];
  for (const price of prices) {
    const level = effectiveLevelFor(levels, price.packLevelId, at);
    const sizes = level ? resolvePackSizes(levels, level.id, at) : null;
    const packUnits = sizes ? (sizes.counterUnits ?? sizes.receivingUnits) : null;
    if (!level || packUnits === null) {
      if (price.packPriceMinor === 0) {
        findings.push({ ...price, packUnits: null, zeroUnits: ['PACK (pack size unresolved)'] });
      }
      continue;
    }
    const marked = markUnsellableSaleUnits(auditSaleUnits(levels, level, packUnits, at), {
      printedMrpMinor: price.packPriceMinor,
      unitsPerPack: packUnits,
      roundingIncrementMinor: price.roundingIncrementMinor,
    });
    const zeroUnits = marked
      .filter((option) => option.notSellableReason)
      .map((option) => `${option.levelLabel} (${option.canonicalUnitsPerSaleUnit} units)`);
    if (zeroUnits.length > 0) findings.push({ ...price, packUnits, zeroUnits });
  }
  return findings;
}

/**
 * The only text the audit script prints for a failure. It never includes the
 * error message, because a connection or URL parse error can echo the
 * connection string (host, user, password). Only the error class name is added,
 * and only when it is a plain identifier.
 */
export function auditFailureMessage(error: unknown): string {
  const name =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.constructor.name)
      ? error.constructor.name
      : 'UnknownError';
  return (
    `Pack-size audit failed (${name}). ` +
    'Check AUDIT_DATABASE_URL (or DATABASE_URL), the organisation id and the arguments; ' +
    'connection details are never printed.'
  );
}
