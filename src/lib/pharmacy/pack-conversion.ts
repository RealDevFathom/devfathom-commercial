/**
 * PUR-02 — the pack → canonical-unit conversion, derived rather than typed.
 *
 * Every purchasing and receiving write in `@/server/routers/pharmacy-purchasing`
 * takes `canonicalUnitsPerPack` as an input. That number is not the operator's
 * to know: it is already in the `PackLevel` hierarchy the pharmacy configured,
 * and asking a goods-in bench to retype it is both UX rule 1 and a route to
 * unsaleable stock — §8A invariant 2 makes the lot's pack conversion part of
 * what the batch is, so a mistyped multiplier is a costing error that survives
 * into the ledger.
 *
 * `unitsPerParent` counts how many of the next level down fit inside one pack at
 * this level, so a leaf level's value is already canonical base units per pack
 * and every level above it multiplies down the chain.
 */

import {
  packLevelCanonicalUnits,
  saleUnitOptions,
  type PackLevelNode as SalePackLevel,
} from './counter-pricing';
import { PharmacyMedicineError } from './medicine';

export type PackLevelNode = {
  id: string;
  level: string;
  unitsPerParent: number;
  parentPackLevelId: string | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
};

export type PackConversionStep = {
  packLevelId: string;
  level: string;
  unitsPerParent: number;
};

export type PackConversion = {
  packLevelId: string;
  level: string;
  canonicalUnitsPerPack: number;
  /** Outermost to innermost, so a caller can print "1 CARTON = 5 BOX = 50 units". */
  chain: readonly PackConversionStep[];
};

/**
 * The ONE pack-size rule, shared by receiving and the counter: the canonical
 * units in one pack at each level of a chain (outermost first) is the product
 * of `unitsPerParent` from that level down to the innermost level.
 */
export function canonicalUnitsDownChain(unitsPerParent: readonly number[]): number[] {
  const totals: number[] = new Array(unitsPerParent.length).fill(1);
  let running = 1;
  for (let index = unitsPerParent.length - 1; index >= 0; index -= 1) {
    const factor = unitsPerParent[index]!;
    running *= factor;
    if (!Number.isSafeInteger(factor) || factor <= 0 || !Number.isSafeInteger(running)) {
      throw new PharmacyMedicineError('INVALID_CONVERSION');
    }
    totals[index] = running;
  }
  return totals;
}

/** Use the counter's conversion for standalone packs and complete sale hierarchies. */
export function salePackUnits(
  levels: readonly SalePackLevel[],
  id: string,
  at = new Date()
): number {
  const counts = packLevelCanonicalUnits({ packLevels: levels, packLevelId: id, at });
  if (counts.length !== 1) throw new PharmacyMedicineError('INVALID_CONVERSION');
  const units = counts[0]!;
  const options = saleUnitOptions({ packLevels: levels, rootPackLevelId: id, unitsPerPack: units });
  const root = levels.find((level) => level.id === id)!;
  const standalone =
    root.parentPackLevelId === null && options.every((option) => option.packLevelId === id);
  if (!standalone && options.at(-1)?.levelLabel !== 'UNIT') {
    throw new PharmacyMedicineError('INVALID_CONVERSION');
  }
  return units;
}

/** A pack level is usable only while its version is the effective one. */
export function isEffective(level: PackLevelNode, at: Date): boolean {
  return (
    level.effectiveFrom.getTime() <= at.getTime() &&
    (level.effectiveTo === null || level.effectiveTo.getTime() > at.getTime())
  );
}

/**
 * A level can be superseded by a revision that has not started yet, so both
 * versions exist in the table at once; only the effective ones form the chain.
 *
 * A malformed hierarchy — a cycle, or a level whose parent is not effective —
 * must not hang the console or silently invent a multiplier, so descent stops
 * at the first level it has already visited and a branch point is resolved
 * deterministically by (level, id) rather than by insertion order.
 */
export function packConversions(
  levels: readonly PackLevelNode[],
  at: Date = new Date()
): PackConversion[] {
  const effective = levels.filter((level) => isEffective(level, at));
  const children = new Map<string, PackLevelNode[]>();
  for (const level of effective) {
    if (!level.parentPackLevelId) continue;
    const siblings = children.get(level.parentPackLevelId) ?? [];
    siblings.push(level);
    children.set(level.parentPackLevelId, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => a.level.localeCompare(b.level) || a.id.localeCompare(b.id));
  }

  return effective.map((level) => {
    const chain: PackConversionStep[] = [];
    const seen = new Set<string>();
    let cursor: PackLevelNode | undefined = level;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push({
        packLevelId: cursor.id,
        level: cursor.level,
        unitsPerParent: cursor.unitsPerParent,
      });
      cursor = children.get(cursor.id)?.[0];
    }
    return {
      packLevelId: level.id,
      level: level.level,
      canonicalUnitsPerPack: chain.reduce((total, step) => total * step.unitsPerParent, 1),
      chain,
    };
  });
}

/**
 * The sentence the receiving bench reads back after a pack level is chosen, so
 * the conversion being applied is visible before the quantity is committed.
 */
export function describePackConversion(conversion: PackConversion, packs = 1): string {
  const units = conversion.canonicalUnitsPerPack * packs;
  const label = `${packs} ${conversion.level}${packs === 1 ? '' : 's'}`;
  if (conversion.chain.length <= 1) return `${label} = ${units} units`;
  const inner = conversion.chain
    .slice(1)
    .map((step, index) => {
      const multiplier = conversion.chain
        .slice(0, index + 1)
        .reduce((total, previous) => total * previous.unitsPerParent, packs);
      return `${multiplier} ${step.level}${multiplier === 1 ? '' : 's'}`;
    })
    .join(' = ');
  return `${label} = ${inner} = ${units} units`;
}
