/**
 * PH-POS / POS-03 surface — the pack/strip/unit toggle and its exact preview.
 *
 * Pure and database-free. The toggle is derived from the MED-02 pack hierarchy
 * the lot was received against, and every price comes from `priceFromLot` in
 * the pure MED-08 module, so
 * the number the cashier sees before pressing "add" is produced by the SAME
 * derivation the server applies when the line is written (MED-08). A second,
 * prettier client-side price formula is exactly how a counter starts quoting
 * totals it cannot honour.
 *
 * INTEGER CANONICAL UNITS ONLY. Quantities are counts of canonical base units
 * and prices are minor currency units; a non-integer is a programming error and
 * raises rather than rounding.
 */

import { countableDosageForm } from './countable-dosage-form';
import type { Allocation } from './inventory';
import { PharmacyMedicineError, priceFromLot, parseDefaultPackSize } from './medicine';
import { basePackUnitsDownChain, effectivePackLevels, isMisSizedLot } from './pack-conversion';

/** The three units a pharmacy counter sells in (POS-03). */
export type SaleUnitKind = 'PACK' | 'STRIP' | 'UNIT';

/** One node of the MED-02 pack hierarchy, as stored on `PackLevel`. */
export type PackLevelNode = {
  id: string;
  /** `CARTON`, `BOX`, `STRIP` or `UNIT` — the label the operator reads. */
  level: string;
  parentPackLevelId: string | null;
  /** The stored count; `basePackUnitsDownChain` turns it into base units per pack. */
  unitsPerParent: number;
};

export type SaleUnitOption = {
  kind: SaleUnitKind;
  packLevelId: string;
  /** The stored pack-level label, so a CARTON is not relabelled "pack". */
  levelLabel: string;
  /** Canonical base units contained in one of this sale unit. */
  canonicalUnitsPerSaleUnit: number;
  /**
   * Set when this unit cannot be sold, in plain words (its price would round to zero).
   * The unit stays listed so the cashier sees why, but it is never selectable.
   */
  notSellableReason?: string;
  /**
   * Machine-readable cause, set only for a lot received at the wrong pack size
   * (`isMisSizedLot`); `notSellableReason` then says it in plain words.
   */
  notSellableCode?: 'MIS_SIZED_LOT';
};

/** The first unit of a row that can be sold, or null when none can. */
export function firstSellableSaleUnit<T extends Pick<SaleUnitOption, 'notSellableReason'>>(
  options: readonly T[]
): T | null {
  return options.find((option) => !option.notSellableReason) ?? null;
}

/** The plain reason shown when a sale unit's price would be zero. */
export const ZERO_PRICE_UNIT_REASON =
  'This pack size cannot be sold: its price would be zero. Check the printed MRP and rounding.';

/** The plain reason shown on a smaller unit of a lot received at the wrong pack size. */
export const MIS_SIZED_LOT_REASON =
  'This batch was received at the wrong pack size. Sell it as a sealed pack or ask a manager to correct the batch.';

/**
 * The sale units of a mis-sized lot (`isMisSizedLot`): its own sealed pack at the frozen
 * size, which is the only sellable option, and the loose unit listed as not sellable with
 * the reason, so the counter says why. Nothing smaller is cut from such a pack until the
 * batch is corrected.
 */
export function misSizedLotSaleUnits(input: {
  packLevelId: string;
  levelLabel: string;
  unitsPerPack: number;
}): SaleUnitOption[] {
  return lotSaleUnitOptions(input).map((option) =>
    option.kind === 'PACK'
      ? option
      : { ...option, notSellableReason: MIS_SIZED_LOT_REASON, notSellableCode: 'MIS_SIZED_LOT' }
  );
}

/**
 * Mark each sale unit of a lot whose price cannot be derived (it would round to zero, or
 * the printed MRP is zero). Never throws for a price: the unit stays listed with its
 * plain reason so the search, the bill and the screen keep working for every other unit.
 */
export function markUnsellableSaleUnits(
  options: readonly SaleUnitOption[],
  lot: { printedMrpMinor: number; unitsPerPack: number; roundingIncrementMinor?: number }
): SaleUnitOption[] {
  return options.map((option) => {
    // Already refused for another reason (a mis-sized lot); keep that reason.
    if (option.notSellableReason) return option;
    try {
      priceFromLot({
        printedMrpMinor: lot.printedMrpMinor,
        canonicalUnitsInPack: lot.unitsPerPack,
        canonicalUnitsPerSaleUnit: option.canonicalUnitsPerSaleUnit,
        roundingIncrementMinor: lot.roundingIncrementMinor,
      });
      return option;
    } catch (error) {
      if (error instanceof PharmacyMedicineError && error.reason === 'INVALID_PRICE') {
        return { ...option, notSellableReason: ZERO_PRICE_UNIT_REASON };
      }
      throw error;
    }
  });
}

function assertPositiveInteger(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new PharmacyMedicineError('INVALID_CONVERSION');
  }
}

/**
 * The chain from the lot's own pack level down to the canonical base unit.
 *
 * Starts at `rootPackLevelId` — the level the lot was received against — rather
 * than at the deepest level in the table, because a lot of strips must not
 * offer a carton the branch never received.
 */
function chainFrom(packLevels: readonly PackLevelNode[], rootPackLevelId: string): PackLevelNode[] {
  const byId = new Map(packLevels.map((node) => [node.id, node]));
  const childrenOf = new Map<string, PackLevelNode[]>();
  for (const node of packLevels) {
    if (node.parentPackLevelId === null) continue;
    const siblings = childrenOf.get(node.parentPackLevelId) ?? [];
    siblings.push(node);
    childrenOf.set(node.parentPackLevelId, siblings);
  }

  const root = byId.get(rootPackLevelId);
  if (!root) throw new PharmacyMedicineError('NOT_FOUND');

  const chain: PackLevelNode[] = [root];
  const guard = new Set<string>([root.id]);
  for (;;) {
    const children = childrenOf.get(chain[chain.length - 1]!.id) ?? [];
    if (children.length === 0) break;
    // A level with two children is an ambiguous hierarchy, not a choice the
    // counter is allowed to make silently.
    if (children.length > 1) throw new PharmacyMedicineError('INVALID_CONVERSION');
    const next = children[0]!;
    if (guard.has(next.id)) throw new PharmacyMedicineError('INVALID_CONVERSION');
    guard.add(next.id);
    chain.push(next);
  }
  return chain;
}

/**
 * The sale units this lot can be sold in, largest first.
 *
 * The deepest level is always `UNIT` (the canonical base unit), the lot's own
 * level is always `PACK`, and anything between them is a `STRIP`. Mapping by
 * POSITION rather than by the stored label is what lets a CARTON → BOX → UNIT
 * medicine and a BOX → STRIP → UNIT medicine share one toggle without the
 * counter inventing a strip that does not exist.
 *
 * `unitsPerPack` is the lot's frozen canonical units per sealed pack; the
 * derived hierarchy must agree with it, otherwise the pack table and the
 * received lot disagree and no price is trustworthy.
 */
export function saleUnitOptions(input: {
  packLevels: readonly PackLevelNode[];
  rootPackLevelId: string;
  unitsPerPack: number;
}): SaleUnitOption[] {
  assertPositiveInteger(input.unitsPerPack);
  const chain = chainFrom(input.packLevels, input.rootPackLevelId);
  // One rule for every shape: the same sizes receiving freezes lots with.
  const canonical = setupCumulativeUnits(chain);
  if (canonical[0] !== input.unitsPerPack) {
    throw new PharmacyMedicineError('INVALID_CONVERSION');
  }
  if (chain.length === 1) {
    // A standalone pack offers itself and, when it holds more than one, the loose unit.
    return lotSaleUnitOptions({
      packLevelId: chain[0]!.id,
      levelLabel: chain[0]!.level,
      unitsPerPack: canonical[0]!,
    });
  }

  return chain.map((node, index) => ({
    kind: index === 0 ? 'PACK' : index === chain.length - 1 ? 'UNIT' : 'STRIP',
    packLevelId: node.id,
    levelLabel: node.level,
    canonicalUnitsPerSaleUnit: canonical[index]!,
  }));
}

/**
 * DEV-724 — the sale units the medicine's OWN pack setup offers, for a lot whose
 * recorded pack level or pack size disagrees with that setup.
 *
 * `saleUnitOptions` starts from the level the lot was received against and
 * refuses when the two disagree. That refusal used to leave the counter unable
 * to sell stock that is physically on the shelf. The medicine's pack setup is
 * still a priceable arrangement: every option is priced pro-rata from the lot's
 * printed MRP and frozen `unitsPerPack`, exactly as `addSaleLine` prices it on
 * the server. Only units that divide the received pack evenly are offered:
 * `priceFromLot` refuses a sale unit bigger than the pack it came in, and a
 * unit that does not divide the pack cannot be cut from it on the shelf.
 *
 * The toggle is anchored at the OUTERMOST setup level that divides every pack
 * size, not at the setup's top: kinds are positional, so anchoring there keeps
 * exactly one PACK and one UNIT (a 100-tablet box lot under a carton setup
 * sells as box / strip / unit, never as two strips).
 *
 * Returns `[]` when the setup itself is ambiguous (no single top level, a level
 * with two children, a cycle) or no level divides the received pack.
 */
export function setupSaleUnitOptions(input: {
  packLevels: readonly PackLevelNode[];
  lotUnitsPerPack: number;
  /**
   * Pack sizes of the other sellable lots the server's FEFO allocation may
   * draw from for the same line; every one of them must price the unit too.
   */
  otherLotUnitsPerPack?: readonly number[];
}): SaleUnitOption[] {
  const packSizes = [input.lotUnitsPerPack, ...(input.otherLotUnitsPerPack ?? [])];
  if (packSizes.some((size) => !Number.isSafeInteger(size) || size <= 0)) return [];
  const ids = new Set(input.packLevels.map((node) => node.id));
  const roots = input.packLevels.filter(
    (node) => node.parentPackLevelId === null || !ids.has(node.parentPackLevelId)
  );
  if (roots.length !== 1) return [];
  const root = roots[0]!;
  try {
    const detached = input.packLevels.map((node) =>
      node.id === root.id ? { ...node, parentPackLevelId: null } : node
    );
    const chain = chainFrom(detached, root.id);
    const cumulative = setupCumulativeUnits(chain);
    const anchor = cumulative.findIndex((units) => packSizes.every((size) => size % units === 0));
    if (anchor === -1) return [];
    return saleUnitOptions({
      packLevels: detached,
      rootPackLevelId: chain[anchor]!.id,
      unitsPerPack: cumulative[anchor]!,
    });
  } catch {
    return [];
  }
}

/** A lot that cannot be sold in any unit of the medicine's setup, in shop words. */
export type CounterPackMismatch = {
  /** How the batch was received, e.g. `1 box = 100 tablets`. */
  received: string;
  /** How the medicine is set up, e.g. `1 box = 10 strips × 10 tablets`; null when unclear. */
  setup: string | null;
};

/** A pack level as stored, with the version window the counter reads. */
type DatedPackLevelNode = PackLevelNode & {
  effectiveFrom?: Date;
  effectiveTo?: Date | null;
  versionGroupId?: string;
};

/**
 * DEV-830 (F05): the canonical base units one sale unit at `packLevelId` holds,
 * derived from the stored pack setup alone. Both arrangements the counter can
 * offer are read: the full hierarchy (`saleUnitOptions`) and the setup in effect
 * at `at` (`setupSaleUnitOptions`). A broken or ambiguous chain offers nothing.
 * The server compares a requested multiplier with these counts, so a request
 * cannot sell a pack while charging and debiting a single unit.
 */
export function packLevelCanonicalUnits(input: {
  packLevels: readonly DatedPackLevelNode[];
  packLevelId: string;
  at: Date;
}): number[] {
  const counts = new Set<number>();
  const read = (levels: readonly DatedPackLevelNode[]) => {
    try {
      const chain = chainFrom(levels, input.packLevelId);
      // Across every stored version, a chain that stops at a version whose other
      // version holds the children is cut short, not a complete chain to a leaf.
      const leaf = chain[chain.length - 1] as DatedPackLevelNode;
      if (
        leaf.versionGroupId !== undefined &&
        levels.some(
          (node) =>
            node.parentPackLevelId !== null &&
            levels.some(
              (parent) =>
                parent.id === node.parentPackLevelId &&
                parent.versionGroupId === leaf.versionGroupId
            )
        )
      )
        return;
      counts.add(setupCumulativeUnits(chain)[0]!);
    } catch {
      // Not derivable from this arrangement.
    }
  };
  read(input.packLevels);
  const effective = effectivePackLevels(input.packLevels, input.at);
  const ids = new Set(effective.map((node) => node.id));
  const roots = effective.filter(
    (node) => node.parentPackLevelId === null || !ids.has(node.parentPackLevelId)
  );
  read(
    roots.length === 1
      ? effective.map((node) =>
          node.id === roots[0]!.id ? { ...node, parentPackLevelId: null } : node
        )
      : effective
  );
  return [...counts];
}

/** A legacy box may describe its strips without storing child pack levels.
 * Derive only a two-factor tablet/capsule box, never mutate receiving conversions.
 * Shared with the server's multiplier validation; client requests cannot supply wording.
 */
export function legacyStripOption(input: {
  packLevels: readonly PackLevelNode[];
  packLevelId: string;
  presentation?: string;
  dosageForm: string | null;
}): SaleUnitOption | null {
  const pack = input.packLevels.find((level) => level.id === input.packLevelId);
  if (
    !pack ||
    pack.parentPackLevelId !== null ||
    pack.level !== 'BOX' ||
    input.packLevels.some((level) => level.parentPackLevelId === pack.id) ||
    !['tablet', 'capsule'].includes(counterUnitNoun(input.dosageForm))
  )
    return null;
  const wording = input.presentation ?? '';
  const parsed = parseDefaultPackSize(wording);
  // Require exactly two integer factors; reject measurements, extra factors and labels
  // describing containers rather than tablets. The importer already reviews this wording.
  const factors = wording.match(
    /^(?:box|blister)?\s*(\d+)\s*[x×*]\s*(\d+)(?:['’]s|\s*(?:tablets?|capsules?))?\s*$/i
  );
  if (
    !factors ||
    !parsed ||
    parsed.level !== 'BOX' ||
    parsed.unitsPerParent !== pack.unitsPerParent ||
    Number(factors[1]) <= 1 ||
    Number(factors[2]) <= 1
  )
    return null;
  return {
    kind: 'STRIP',
    packLevelId: pack.id,
    levelLabel: 'STRIP',
    canonicalUnitsPerSaleUnit: Number(factors[2]),
  };
}

/** A stored pack level as the sale-line lot rule reads it: the level plus its presentation. */
export type SaleLinePackLevel = DatedPackLevelNode & { presentationId: string };

/** The line a lot is asked to serve: its pack level, sale-unit size and (when known) kind. */
export type SaleLineSize = {
  packLevelId?: string | null;
  canonicalUnitsPerSaleUnit?: number;
  saleUnit?: SaleUnitKind;
};

/**
 * How one lot may serve a sale line (T3e review 3). `ANY`: any of its units, by FEFO, as
 * before. `WHOLE_PACKS`: only whole sealed packs at its frozen size. `null`: not at all.
 */
export type SaleLineLotFit = 'ANY' | 'WHOLE_PACKS' | null;

/**
 * Whether a line's size is what its level holds TODAY: a loose unit, a size the stored
 * setup gives that level (`packLevelCanonicalUnits`), or a legacy strip (`legacyStripOption`),
 * the same readings `assertSaleUnitConversion` accepts before its DEV-717 lot fallback.
 * `packLevels` are the line's presentation's levels.
 */
export function saleLineSizeIsToday(input: {
  packLevels: readonly DatedPackLevelNode[];
  packLevelId: string;
  canonicalUnitsPerSaleUnit: number;
  saleUnit?: SaleUnitKind;
  presentation?: string;
  dosageForm: string | null;
  at: Date;
}): boolean {
  const size = input.canonicalUnitsPerSaleUnit;
  // A loose unit is one base unit whatever the level; a PACK or STRIP of 1 is checked below.
  if (input.saleUnit === 'UNIT' || (input.saleUnit === undefined && size === 1)) return size === 1;
  if (!input.packLevels.some((level) => level.id === input.packLevelId)) return false;
  if (packLevelCanonicalUnits(input).includes(size)) return true;
  if (input.saleUnit !== undefined && input.saleUnit !== 'STRIP') return false;
  return legacyStripOption(input)?.canonicalUnitsPerSaleUnit === size;
}

/**
 * THE rule for which lots may serve a sale line, shared by the sale allocator, customer
 * order and refill reservations, and the counter's available counts online and offline.
 *
 * 1. A normal line (its size is its level's size today, `saleLineSizeIsToday`) is served
 *    by any correctly sized lot (`ANY`), in FEFO order as before; a mis-sized lot
 *    (`isMisSizedLot`) never serves it.
 * 2. A mis-sized lot serves a line only when the line is at the lot's own level (or the
 *    same version group) AND the line's size is the lot's frozen size, in whole sealed
 *    packs (`WHOLE_PACKS`).
 * 3. A line accepted only through the DEV-717 lot fallback (not today's size) is served
 *    only by lots at its level frozen at its size, in whole sealed packs.
 *
 * A line with no level or size (the inventory allocation procedure) is a normal line.
 * Blocked stock is the caller's business: this reads sizes only. Pure.
 */
export function saleLineLotFits(input: {
  /** Every stored level of every presentation the line and the lots belong to. */
  packLevels: readonly SaleLinePackLevel[];
  /** Wording and dosage form by presentation id, for the legacy strip reading. */
  presentations?: ReadonlyMap<string, { presentation?: string; dosageForm: string | null }>;
  line: SaleLineSize;
  lots: readonly { packLevelId?: string | null; unitsPerPack: number }[];
  at: Date;
}): { fit: SaleLineLotFit; misSized: boolean }[] {
  const byId = new Map(input.packLevels.map((level) => [level.id, level]));
  const levelsOf = (presentationId: string) =>
    input.packLevels.filter((level) => level.presentationId === presentationId);
  const lineLevel = input.line.packLevelId ? byId.get(input.line.packLevelId) : undefined;
  const size = input.line.canonicalUnitsPerSaleUnit;
  // A line whose level is not among `packLevels` cannot be classified (every stored line
  // names a stored level, so this is only an unread setup): its size is not questioned and
  // only the mis-sized lot rule applies.
  const today =
    !input.line.packLevelId ||
    size === undefined ||
    lineLevel === undefined ||
    saleLineSizeIsToday({
      packLevels: levelsOf(lineLevel.presentationId),
      packLevelId: lineLevel.id,
      canonicalUnitsPerSaleUnit: size,
      saleUnit: input.line.saleUnit,
      presentation: input.presentations?.get(lineLevel.presentationId)?.presentation,
      dosageForm: input.presentations?.get(lineLevel.presentationId)?.dosageForm ?? null,
      at: input.at,
    });
  return input.lots.map((lot) => {
    const own = lot.packLevelId ? byId.get(lot.packLevelId) : undefined;
    const unitsPerPack = Number(lot.unitsPerPack);
    const misSized =
      own !== undefined &&
      isMisSizedLot({
        packLevels: levelsOf(own.presentationId),
        packLevelId: own.id,
        unitsPerPack,
        at: input.at,
      });
    if (today && !misSized) return { fit: 'ANY', misSized };
    const sameLevel =
      own !== undefined &&
      lineLevel !== undefined &&
      (own.id === lineLevel.id ||
        (own.versionGroupId !== undefined && own.versionGroupId === lineLevel.versionGroupId));
    return { fit: sameLevel && unitsPerPack === size ? 'WHOLE_PACKS' : null, misSized };
  });
}

/** Units one stock bucket can give a line under its fit: whole sealed packs only for `WHOLE_PACKS`. */
export function saleLineServableUnits(
  fit: SaleLineLotFit,
  bucket: { unitsPerPack: number; sealedPacks: number; availableUnits: number }
): number {
  const available = Math.max(0, Number(bucket.availableUnits));
  if (fit === 'ANY') return available;
  if (fit === null) return 0;
  const unitsPerPack = Number(bucket.unitsPerPack);
  return (
    Math.max(0, Math.min(Number(bucket.sealedPacks), Math.floor(available / unitsPerPack))) *
    unitsPerPack
  );
}

type CounterPackBalance = {
  packLevelId?: string | null;
  unitsPerPack: number;
  availableUnits: number;
  sealedPacks: number;
  looseUnits: number;
  wholePackOnly?: boolean;
};

/**
 * An ordinary PACK can use loose units but cannot open a pack. FEFO empties
 * every bucket before the last. If the last cannot give its partial amount,
 * take the next whole pack there and leave the excess loose units on the
 * earlier shelves, latest first. Keep every already feasible split unchanged.
 */
export function fitCounterPackAllocation(
  allocations: readonly Allocation[],
  packLevelId: string,
  unitsPerPack: number,
  balanceFor: (part: Allocation) => CounterPackBalance | undefined
): readonly Allocation[] {
  const end = allocations.length - 1;
  if (end < 1 || !Number.isSafeInteger(unitsPerPack) || unitsPerPack <= 1) return allocations;
  const last = allocations[end]!;
  const remainder = last.units % unitsPerPack;
  if (!remainder) return allocations;
  const balances = allocations.map(balanceFor);
  const tail = balances[end];
  if (!tail || remainder <= tail.looseUnits) return allocations;

  let excess = unitsPerPack - remainder;
  if (last.units + excess > Number(tail.availableUnits)) return allocations;
  let total = 0;
  for (const [index, part] of allocations.entries()) {
    const row = balances[index];
    // A net balance below physical stock signals a claim, reservation or quota.
    if (
      !row ||
      row.wholePackOnly !== false ||
      row.packLevelId !== packLevelId ||
      row.unitsPerPack !== unitsPerPack ||
      Number(row.availableUnits) !== row.sealedPacks * unitsPerPack + row.looseUnits ||
      !Number.isSafeInteger(part.units) ||
      part.units <= 0 ||
      (index < end && part.units !== Number(row.availableUnits))
    )
      return allocations;
    total += part.units;
  }
  if (!Number.isSafeInteger(total) || total % unitsPerPack !== 0) return allocations;

  const adjusted = allocations.map((part) => ({ ...part }));
  adjusted[end]!.units += excess;
  for (let index = end - 1; index >= 0 && excess > 0; index--) {
    // A previously opened pack may still have all its units on the shelf.
    const leave = Math.min(excess, balances[index]!.looseUnits);
    adjusted[index]!.units -= leave;
    excess -= leave;
  }
  // Never replace the recommended first bucket or change the quantity sold.
  if (excess || !adjusted[0]!.units) return allocations;
  return adjusted.filter((part) => part.units > 0);
}

/** The unit a manually staged line starts on: one loose tablet or capsule (else its
 * strip), otherwise the largest unit. The operator can still pick any offered unit. */
export function preferredSaleUnitOption<T extends SaleUnitOption>(
  options: readonly T[],
  dosageForm: string | null
): T | null {
  const sellable = options.filter((option) => !option.notSellableReason);
  return (
    (['tablet', 'capsule'].includes(counterUnitNoun(dosageForm))
      ? (looseSaleUnitOption(sellable) ?? sellable.find((option) => option.levelLabel === 'STRIP'))
      : null) ??
    sellable[0] ??
    null
  );
}

/** Compact shop labels for the priced unit selector. */
export function saleUnitLabel(option: SaleUnitOption, dosageForm: string | null): string {
  const noun =
    option.canonicalUnitsPerSaleUnit === 1
      ? counterUnitNoun(dosageForm)
      : packWord(option.levelLabel);
  const title = noun.charAt(0).toUpperCase() + noun.slice(1);
  return option.canonicalUnitsPerSaleUnit === 1
    ? title
    : `${title} of ${option.canonicalUnitsPerSaleUnit}`;
}

/**
 * The counter's sale units for one lot (DEV-724).
 *
 * The lot's own received pack level is preferred. When it disagrees with the
 * medicine's pack setup, the medicine's current setup is used instead (pack,
 * strip and loose), priced from the same lot so the server's `addSaleLine`
 * derives the same price. When the setup cannot price the lot either, the lot's
 * own sealed pack and loose unit are offered (`lotSaleUnitOptions`, DEV-717).
 * Only when nothing is sellable is a plain-words mismatch reported.
 */
export function resolveCounterSaleUnits(input: {
  packLevels: readonly (PackLevelNode & {
    effectiveFrom?: Date;
    effectiveTo?: Date | null;
    versionGroupId?: string;
  })[];
  lotPackLevelId: string;
  lotPackLevelLabel: string | null;
  lotUnitsPerPack: number;
  /** Pack sizes of the other sellable lots FEFO may also allocate this line from. */
  otherLotUnitsPerPack?: readonly number[];
  dosageForm: string | null;
  presentation?: string;
  at: Date;
}): { saleUnits: SaleUnitOption[]; packMismatch: CounterPackMismatch | null } {
  // A lot received at the wrong pack size sells only as its own sealed pack at the frozen
  // size; the sale allocator refuses any other line size from it (`isMisSizedLot`).
  // An unusable frozen size (zero) is not a sealed pack; it is reported below instead.
  if (
    Number.isSafeInteger(input.lotUnitsPerPack) &&
    input.lotUnitsPerPack > 0 &&
    isMisSizedLot({
      packLevels: input.packLevels,
      packLevelId: input.lotPackLevelId,
      unitsPerPack: input.lotUnitsPerPack,
      at: input.at,
    })
  ) {
    return {
      saleUnits: misSizedLotSaleUnits({
        packLevelId: input.lotPackLevelId,
        levelLabel: input.lotPackLevelLabel ?? 'PACK',
        unitsPerPack: input.lotUnitsPerPack,
      }),
      packMismatch: null,
    };
  }
  try {
    const saleUnits = saleUnitOptions({
      packLevels: input.packLevels,
      rootPackLevelId: input.lotPackLevelId,
      unitsPerPack: input.lotUnitsPerPack,
    });
    const strip = legacyStripOption({ ...input, packLevelId: input.lotPackLevelId });
    if (
      strip &&
      !saleUnits.some((option) => option.kind === 'STRIP') &&
      (input.otherLotUnitsPerPack ?? []).every(
        (size) => size % strip.canonicalUnitsPerSaleUnit === 0
      )
    ) {
      saleUnits.splice(1, 0, strip);
    }
    return { saleUnits, packMismatch: null };
  } catch {
    // Fall through to the medicine's own setup below.
  }
  const effective = effectivePackLevels(input.packLevels, input.at);
  const setupUnits = setupSaleUnitOptions({
    packLevels: effective,
    lotUnitsPerPack: input.lotUnitsPerPack,
    otherLotUnitsPerPack: input.otherLotUnitsPerPack,
  });
  // T3e: a lot the one rule sizes differently from its frozen `unitsPerPack` was
  // answered above (`isMisSizedLot`). This guard is kept for a level only the counter's
  // other arrangements can size: the setup never offers the lot's own level or one
  // above it at a setup size, which would sell part of the sealed pack under its own
  // name or relabel it as a larger pack; such a lot falls to its own frozen pack below.
  const lot = input.packLevels.find((node) => node.id === input.lotPackLevelId);
  const lotLevelSizes = packLevelCanonicalUnits({
    packLevels: input.packLevels,
    packLevelId: input.lotPackLevelId,
    at: input.at,
  });
  const resizesLotLevel =
    lotLevelSizes.length > 0 &&
    !lotLevelSizes.includes(input.lotUnitsPerPack) &&
    setupUnits.some((option) => {
      const node = effective.find((level) => level.id === option.packLevelId);
      return (
        option.packLevelId === input.lotPackLevelId ||
        (lot?.versionGroupId !== undefined && node?.versionGroupId === lot.versionGroupId)
      );
    });
  const saleUnits = resizesLotLevel ? [] : setupUnits;
  if (saleUnits.length > 0) return { saleUnits, packMismatch: null };
  try {
    // FEFO may also draw on the other lots, so the sealed pack is offered only
    // when every one of them can price it; the loose unit always divides.
    const otherSizes = input.otherLotUnitsPerPack ?? [];
    const lotUnits = lotSaleUnitOptions({
      packLevelId: input.lotPackLevelId,
      levelLabel: input.lotPackLevelLabel ?? 'PACK',
      unitsPerPack: input.lotUnitsPerPack,
    }).filter((option) =>
      otherSizes.every((size) => size % option.canonicalUnitsPerSaleUnit === 0)
    );
    if (lotUnits.length > 0) return { saleUnits: lotUnits, packMismatch: null };
  } catch {
    // An unusable lot conversion is reported below.
  }
  const noun = counterUnitNoun(input.dosageForm);
  return {
    saleUnits: [],
    packMismatch: {
      received: `1 ${packWord(input.lotPackLevelLabel ?? 'pack')} = ${input.lotUnitsPerPack} ${plural(noun, input.lotUnitsPerPack)}`,
      setup: describePackSetup(effective, noun),
    },
  };
}

/**
 * Canonical units in one pack at each level of a setup chain, outermost first,
 * by the one rule receiving also freezes lots with (`basePackUnitsDownChain`).
 */
function setupCumulativeUnits(chain: readonly PackLevelNode[]): number[] {
  return basePackUnitsDownChain(chain, chain[0]!.parentPackLevelId !== null);
}

/**
 * The pack setup in shop words, outermost first: `1 box = 10 strips × 10 tablets`.
 * Null when the setup has no single, unambiguous chain to describe.
 */
export function describePackSetup(
  packLevels: readonly PackLevelNode[],
  unitNoun: string
): string | null {
  const ids = new Set(packLevels.map((node) => node.id));
  const roots = packLevels.filter(
    (node) => node.parentPackLevelId === null || !ids.has(node.parentPackLevelId)
  );
  if (roots.length !== 1) return null;
  let chain: PackLevelNode[];
  let sizes: number[];
  try {
    chain = chainFrom(packLevels, roots[0]!.id);
    sizes = setupCumulativeUnits(chain);
  } catch {
    return null;
  }
  const top = chain[0]!;
  if (chain.length === 1) {
    return `1 ${packWord(top.level)} = ${sizes[0]} ${plural(unitNoun, sizes[0]!)}`;
  }
  // Each level below the top, counted inside its parent; a base-unit leaf (size 1) is
  // named by the unit noun, and a container leaf adds the units it holds.
  const parts = chain.slice(1).map((node, index) => {
    const count = sizes[index]! / sizes[index + 1]!;
    const noun = sizes[index + 1] === 1 ? unitNoun : packWord(node.level);
    return `${count} ${plural(noun, count)}`;
  });
  const leafUnits = sizes[sizes.length - 1]!;
  if (leafUnits !== 1) parts.push(`${leafUnits} ${plural(unitNoun, leafUnits)}`);
  return `1 ${packWord(top.level)} = ${parts.join(' × ')}`;
}

/**
 * Tablet forms count in tablets, capsules in capsules, anything else in units. The
 * stock ledger auto-opens a pack by the same `countableDosageForm` rule.
 */
export function counterUnitNoun(dosageForm: string | null | undefined): string {
  return countableDosageForm(dosageForm) ?? 'unit';
}

export function plural(noun: string, count: number): string {
  if (count === 1) return noun;
  return /(s|x|z|ch|sh)$/.test(noun) ? `${noun}es` : `${noun}s`;
}

function packWord(level: string): string {
  return level.toLowerCase().replace(/_/g, ' ');
}

/**
 * The sale units a lot can always be sold in from its own frozen conversion:
 * the sealed pack and, when the pack holds more than one, the loose canonical
 * unit. No strip is offered because a strip only exists in a pack hierarchy.
 *
 * Used for a standalone pack, and as the fallback when the pack table no
 * longer agrees with the received lot: `unitsPerPack` is what the server
 * prices from (MED-08), so both options remain prices the server will honour.
 */
export function lotSaleUnitOptions(input: {
  packLevelId: string;
  levelLabel: string;
  unitsPerPack: number;
}): SaleUnitOption[] {
  assertPositiveInteger(input.unitsPerPack);
  const pack: SaleUnitOption = {
    kind: 'PACK',
    packLevelId: input.packLevelId,
    levelLabel: input.levelLabel,
    canonicalUnitsPerSaleUnit: input.unitsPerPack,
  };
  if (input.unitsPerPack === 1) return [pack];
  return [
    pack,
    {
      kind: 'UNIT',
      packLevelId: input.packLevelId,
      levelLabel: 'UNIT',
      canonicalUnitsPerSaleUnit: 1,
    },
  ];
}

/**
 * The option the loose-unit chord (F5) selects: the `UNIT` option, or, for a
 * lot received at the base level, the option that already sells exactly one
 * canonical unit. `null` means no loose unit is sellable for this lot.
 */
export function looseSaleUnitOption<
  T extends Pick<SaleUnitOption, 'kind' | 'canonicalUnitsPerSaleUnit' | 'notSellableReason'>,
>(options: readonly T[]): T | null {
  return (
    options.find((option) => option.kind === 'UNIT' && !option.notSellableReason) ??
    options.find((option) => option.canonicalUnitsPerSaleUnit === 1 && !option.notSellableReason) ??
    null
  );
}

export type SaleLinePreview = {
  option: SaleUnitOption;
  quantity: number;
  /** Canonical base units this line consumes — what FEFO will allocate. */
  canonicalUnits: number;
  /** Price of one sale unit, derived per MED-08 and never above the ceiling. */
  unitPriceMinor: number;
  /** The pro-rata ceiling for one sale unit, shown so the derivation is legible. */
  proRataCeilingMinor: number;
  grossMinor: number;
  /** Safe stock the branch can actually cover this line from. */
  availableUnits: number;
  sufficient: boolean;
  shortfallUnits: number;
};

/**
 * The exact quantity and price for a candidate line, before anything is sent.
 *
 * `availableUnits` is the SAFE on-hand total (blocked lots already excluded), so
 * `sufficient` answers the only question the cashier has: can this bill be
 * filled now, or is this a POS-10 unfulfilled-demand event.
 */
export function previewSaleLine(input: {
  option: SaleUnitOption;
  quantity: number;
  printedMrpMinor: number;
  unitsPerPack: number;
  roundingIncrementMinor?: number;
  availableUnits: number;
}): SaleLinePreview {
  assertPositiveInteger(input.quantity);
  assertPositiveInteger(input.option.canonicalUnitsPerSaleUnit);
  if (!Number.isSafeInteger(input.availableUnits) || input.availableUnits < 0) {
    throw new PharmacyMedicineError('INVALID_CONVERSION');
  }

  const canonicalUnits = input.quantity * input.option.canonicalUnitsPerSaleUnit;
  if (!Number.isSafeInteger(canonicalUnits)) {
    throw new PharmacyMedicineError('INVALID_CONVERSION');
  }

  const price = priceFromLot({
    printedMrpMinor: input.printedMrpMinor,
    canonicalUnitsInPack: input.unitsPerPack,
    canonicalUnitsPerSaleUnit: input.option.canonicalUnitsPerSaleUnit,
    roundingIncrementMinor: input.roundingIncrementMinor,
  });
  const grossMinor = price.unitPriceMinor * input.quantity;
  if (!Number.isSafeInteger(grossMinor)) {
    throw new PharmacyMedicineError('INVALID_CONVERSION');
  }

  return {
    option: input.option,
    quantity: input.quantity,
    canonicalUnits,
    unitPriceMinor: price.unitPriceMinor,
    proRataCeilingMinor: price.proRataCeilingMinor,
    grossMinor,
    availableUnits: input.availableUnits,
    sufficient: canonicalUnits <= input.availableUnits,
    shortfallUnits: Math.max(0, canonicalUnits - input.availableUnits),
  };
}

/**
 * POS-03 acceptance: "repeat scan increments the same unit".
 *
 * A rescan of a medicine already staged in the same sale unit raises that
 * line's quantity instead of stacking a second line, which is what makes a
 * barcode gun usable at counter speed.
 */
export function incrementRepeatScan<
  T extends { medicineId: string; packLevelId: string; saleUnit: SaleUnitKind; quantity: number },
>(lines: readonly T[], scan: Omit<T, 'quantity'> & { quantity?: number }): T[] {
  const step = scan.quantity ?? 1;
  assertPositiveInteger(step);
  const index = lines.findIndex(
    (line) =>
      line.medicineId === scan.medicineId &&
      line.packLevelId === scan.packLevelId &&
      line.saleUnit === scan.saleUnit
  );
  if (index === -1) return [...lines, { ...(scan as T), quantity: step }];
  return lines.map((line, position) =>
    position === index ? { ...line, quantity: line.quantity + step } : line
  );
}

/** Safe on-hand stock in the cashier's chosen sale unit, e.g. "236 strips". */
export function onHandInSaleUnitLabel(
  preview: Pick<SaleLinePreview, 'option' | 'availableUnits'>
): string {
  const perUnit = Math.max(1, preview.option.canonicalUnitsPerSaleUnit);
  const count = Math.floor(preview.availableUnits / perUnit);
  const name = preview.option.levelLabel.trim().toLowerCase() || 'unit';
  return `${count} ${plural(name, count)}`;
}
