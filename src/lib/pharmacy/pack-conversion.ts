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
 * ONE rule turns stored `unitsPerParent` values into base units per pack, and
 * both receiving (which freezes a lot's `unitsPerPack`) and every counter path
 * read it from `basePackUnitsDownChain` below. See that function for the rule.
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
  /** When present, a child of a closed version is re-linked to the effective one. */
  versionGroupId?: string;
};

export type PackConversionStep = {
  packLevelId: string;
  level: string;
  unitsPerParent: number;
  /** Base units in one pack at this step, by `basePackUnitsDownChain`. */
  canonicalUnitsPerPack: number;
};

export type PackConversion = {
  packLevelId: string;
  level: string;
  canonicalUnitsPerPack: number;
  /** Outermost to innermost, so a caller can print "1 CARTON = 5 BOX = 50 units". */
  chain: readonly PackConversionStep[];
};

/** Stored levels that hold other levels; any other leaf label (UNIT, TABLET, ...) is a base unit. */
export const CONTAINER_PACK_LEVELS: ReadonlySet<string> = new Set([
  'CARTON',
  'BOX',
  'STRIP',
  'PACK',
]);

/**
 * THE pack-size rule, shared by receiving and the counter: base units in one pack at
 * each level of `chain`, outermost first. `chain` runs from any level down to the
 * leaf; `underParent` says whether its first level sits inside another level.
 *
 * Two encodings of `unitsPerParent` are stored:
 *
 * - Base-unit leaf (the leaf is UNIT, TABLET, ... and stores more than 1, under a
 *   parent): a level's value is how many of THAT level fit in its parent. The leaf
 *   is 1 base unit and each level holds its child's size x the child's value, so
 *   BOX1 > STRIP10 > UNIT10 is box 100, strip 10, unit 1. The top level's own value
 *   has no parent to count against and is not used: CARTON5 > BOX4 > STRIP10 >
 *   UNIT10 is carton 400 (4 x 10 x 10), box 100, strip 10, unit 1.
 * - Otherwise (container leaf such as CARTON2 > BOX10 > STRIP10, a base-unit leaf
 *   storing exactly 1, or a standalone pack): a level's value is how many of the
 *   next level down fit in one of it and the leaf's value is base units per leaf
 *   pack, so each level is the product of the values from it down: 200 / 100 / 10.
 *
 * Sizes depend only on the levels below, so any sub-chain gives the same numbers
 * as the full chain. Throws INVALID_CONVERSION for a value that is not a positive
 * safe integer or a size that overflows.
 */
export function basePackUnitsDownChain(
  chain: readonly { level: string; unitsPerParent: number }[],
  underParent: boolean
): number[] {
  if (chain.length === 0) throw new PharmacyMedicineError('INVALID_CONVERSION');
  for (const { unitsPerParent } of chain) {
    if (!Number.isSafeInteger(unitsPerParent) || unitsPerParent <= 0) {
      throw new PharmacyMedicineError('INVALID_CONVERSION');
    }
  }
  const leaf = chain[chain.length - 1]!;
  const baseUnitLeaf =
    !CONTAINER_PACK_LEVELS.has(leaf.level) &&
    leaf.unitsPerParent > 1 &&
    (chain.length > 1 || underParent);
  const sizes: number[] = new Array(chain.length);
  sizes[chain.length - 1] = baseUnitLeaf ? 1 : leaf.unitsPerParent;
  for (let index = chain.length - 2; index >= 0; index -= 1) {
    const size = sizes[index + 1]! * chain[baseUnitLeaf ? index + 1 : index]!.unitsPerParent;
    if (!Number.isSafeInteger(size)) throw new PharmacyMedicineError('INVALID_CONVERSION');
    sizes[index] = size;
  }
  return sizes;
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
 * The levels in effect at `at`. Revising a pack level closes it and creates its
 * successor in the same version group without reparenting its children, so a
 * child may still point at the closed version. It is re-linked to the effective
 * version of that parent.
 */
export function effectivePackLevels<
  T extends {
    id: string;
    parentPackLevelId: string | null;
    effectiveFrom?: Date;
    effectiveTo?: Date | null;
    versionGroupId?: string;
  },
>(packLevels: readonly T[], at: Date): T[] {
  const time = at.getTime();
  const inForce = (node: T) =>
    (node.effectiveFrom === undefined || node.effectiveFrom.getTime() <= time) &&
    (node.effectiveTo === undefined ||
      node.effectiveTo === null ||
      node.effectiveTo.getTime() > time);
  const byId = new Map(packLevels.map((node) => [node.id, node]));
  const effectiveByGroup = new Map<string, string>();
  for (const node of packLevels) {
    if (node.versionGroupId !== undefined && inForce(node)) {
      effectiveByGroup.set(node.versionGroupId, node.id);
    }
  }
  return packLevels.filter(inForce).map((node) => {
    const parent = node.parentPackLevelId === null ? undefined : byId.get(node.parentPackLevelId);
    if (!parent || inForce(parent) || parent.versionGroupId === undefined) return node;
    const current = effectiveByGroup.get(parent.versionGroupId);
    return current ? { ...node, parentPackLevelId: current } : node;
  });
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
  const effective = effectivePackLevels(levels, at);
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

  return effective.flatMap((level) => {
    const path: PackLevelNode[] = [];
    const seen = new Set<string>();
    let cursor: PackLevelNode | undefined = level;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      path.push(cursor);
      cursor = children.get(cursor.id)?.[0];
    }
    let sizes: number[];
    try {
      sizes = basePackUnitsDownChain(path, level.parentPackLevelId !== null);
    } catch {
      // No conversion is offered for a level whose chain cannot be sized.
      return [];
    }
    return [
      {
        packLevelId: level.id,
        level: level.level,
        canonicalUnitsPerPack: sizes[0]!,
        chain: path.map((step, index) => ({
          packLevelId: step.id,
          level: step.level,
          unitsPerParent: step.unitsPerParent,
          canonicalUnitsPerPack: sizes[index]!,
        })),
      },
    ];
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
    .map((step) => {
      const multiplier = (conversion.canonicalUnitsPerPack / step.canonicalUnitsPerPack) * packs;
      return `${multiplier} ${step.level}${multiplier === 1 ? '' : 's'}`;
    })
    .join(' = ');
  return `${label} = ${inner} = ${units} units`;
}
