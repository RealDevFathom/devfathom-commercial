/**
 * DEV-957 phase 1: what an enrolled counter can look up with no connection.
 *
 * Built ONLY from snapshots the runtime installed after verifying their
 * signatures (CATALOG, PRICES, LOT_BALANCES) and from the counter's own quota
 * ledger. A medicine appears only when every one of these holds:
 *
 *  - it is in the signed CATALOG, which the server limits to saleable medicines
 *    that are not prescription-only, controlled, restricted, high-alert or
 *    look-alike sound-alike (pharmacy-offline.ts snapshot operation);
 *  - one of its lots is in the signed PRICES, is not recalled under any signed
 *    safety lease the counter holds, and has a recorded expiry still ahead;
 *  - this counter holds quota units of that lot that it has not used yet, so
 *    nothing it shows could take stock another counter or the shop owns.
 *
 * The price shown is the lot's printed MRP for one sealed pack, which the server
 * charges exactly (`priceFromLot`): no client arithmetic on money happens here.
 * Pure and client-safe.
 */
import type { CounterQuota } from './counter-command-queue';
import {
  lotSaleUnitOptions,
  markUnsellableSaleUnits,
  misSizedLotSaleUnits,
  saleUnitOptions,
  type PackLevelNode,
  type SaleUnitOption,
} from './counter-pricing';
import type { CounterRuntimeState, StoredCounterSnapshot } from './counter-offline-runtime';
import type { PharmacyOfflineSnapshotKind } from './offline-action-matrix';
import { isMisSizedLot, type LotSizingPackLevel } from './pack-conversion';

/** The kinds a cash sale needs (OFF-02 matrix, CASH_OTC_SALE). */
export const OFFLINE_SALE_SNAPSHOT_KINDS: readonly PharmacyOfflineSnapshotKind[] = [
  'CATALOG',
  'PRICES',
  'TAX',
  'RULES',
  'LOT_BALANCES',
];

export type OfflineCatalogueRow = {
  inventoryLotId: string;
  stockLocationId: string;
  medicineId: string;
  medicineName: string;
  presentation: string;
  unitsPerPack: number;
  packPriceMinor: number;
  /** Units this counter may still sell of this lot. */
  unitsLeft: number;
  expiresAt: string;
};

/** DEV-957 phase 2: an offline row with what selling it needs (sale units, rounding). */
export type OfflineSaleRow = OfflineCatalogueRow & {
  presentationId: string;
  /** The pack level the lot was received against. */
  packLevelId: string;
  dosageForm: string | null;
  /**
   * DEV-957 phase 2: the lot's MED-08 rounding increment, as the server prices it. Null on
   * a price list signed before offline selling, which is then good for price check only.
   */
  roundingIncrementMinor: number | null;
  /** The pack, strip and unit this lot can be sold in, largest first. */
  saleUnits: SaleUnitOption[];
  /** The batch printed on the receipt; null when the price list does not carry it. */
  batchNumber: string | null;
};

type CatalogPresentation = {
  id: string;
  presentation: string;
  dosageForm?: string | null;
  packLevels: Array<{ id: string } & Partial<PackLevelNode>>;
};
type CatalogMedicine = {
  id: string;
  productName: string;
  presentations: CatalogPresentation[];
};
type PricedLot = {
  id: string;
  packLevelId: string;
  unitsPerPack: number;
  printedMrpMinor: number;
  receivedExpiresAt: string | null;
  roundingIncrementMinor?: number;
  batchNumber?: string | null;
};

function packNodes(presentation: CatalogPresentation): PackLevelNode[] {
  return (Array.isArray(presentation.packLevels) ? presentation.packLevels : []).flatMap((node) =>
    isRecord(node) &&
    typeof node.id === 'string' &&
    typeof node.level === 'string' &&
    (node.parentPackLevelId === null || typeof node.parentPackLevelId === 'string') &&
    Number.isSafeInteger(node.unitsPerParent)
      ? [
          {
            id: node.id,
            level: node.level,
            parentPackLevelId: node.parentPackLevelId ?? null,
            unitsPerParent: node.unitsPerParent as number,
          },
        ]
      : []
  );
}

/**
 * The units this lot can be sold in, from the signed pack setup: the same derivation the
 * online counter offers (`saleUnitOptions` from the lot's own pack level), else the lot's
 * own frozen conversion (sealed pack and loose unit). The server checks each one against
 * the stored pack setup at replay (assertSaleUnitConversion).
 */
function offlineSaleUnits(
  presentation: CatalogPresentation,
  lot: PricedLot,
  nowMs: number
): SaleUnitOption[] {
  const nodes = packNodes(presentation);
  // The same mis-sized lot check the online counter and the server's allocator apply.
  if (
    isMisSizedLot({
      packLevels: datedPackNodes(presentation),
      packLevelId: lot.packLevelId,
      unitsPerPack: lot.unitsPerPack,
      at: new Date(nowMs),
    })
  ) {
    try {
      return misSizedLotSaleUnits({
        packLevelId: lot.packLevelId,
        levelLabel: nodes.find((node) => node.id === lot.packLevelId)?.level ?? 'PACK',
        unitsPerPack: lot.unitsPerPack,
      });
    } catch {
      return [];
    }
  }
  try {
    return saleUnitOptions({
      packLevels: nodes,
      rootPackLevelId: lot.packLevelId,
      unitsPerPack: lot.unitsPerPack,
    });
  } catch {
    const own = nodes.find((node) => node.id === lot.packLevelId);
    try {
      return lotSaleUnitOptions({
        packLevelId: lot.packLevelId,
        levelLabel: own?.level ?? 'PACK',
        unitsPerPack: lot.unitsPerPack,
      });
    } catch {
      return [];
    }
  }
}

/**
 * T3e review 3: how many of `option` this counter may still sell from `row`'s lot, by the
 * rule the server's allocator applies (`saleLineLotFits`). An offline line names its lot,
 * so only that lot counts: a mis-sized lot (its loose unit is listed `MIS_SIZED_LOT`) gives
 * only its own sealed pack at the frozen size, never loose units. Zero for a unit that
 * cannot be sold.
 */
export function offlineSaleUnitsLeft(
  row: Pick<OfflineSaleRow, 'packLevelId' | 'unitsPerPack' | 'unitsLeft' | 'saleUnits'>,
  option: Pick<SaleUnitOption, 'packLevelId' | 'canonicalUnitsPerSaleUnit' | 'notSellableReason'>
): number {
  if (option.notSellableReason || !Number.isSafeInteger(row.unitsLeft) || row.unitsLeft <= 0)
    return 0;
  const misSized = row.saleUnits.some((unit) => unit.notSellableCode === 'MIS_SIZED_LOT');
  if (
    misSized &&
    (option.packLevelId !== row.packLevelId ||
      option.canonicalUnitsPerSaleUnit !== row.unitsPerPack)
  )
    return 0;
  return Math.floor(row.unitsLeft / option.canonicalUnitsPerSaleUnit);
}

/** The signed pack levels with their version window, so a closed version is read as closed. */
function datedPackNodes(presentation: CatalogPresentation): LotSizingPackLevel[] {
  const levels: unknown[] = Array.isArray(presentation.packLevels) ? presentation.packLevels : [];
  const date = (value: unknown) => {
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? new Date(ms) : undefined;
  };
  return packNodes(presentation).map((node) => {
    const raw = levels.find((entry) => isRecord(entry) && entry.id === node.id) as
      Record<string, unknown> | undefined;
    return {
      ...node,
      ...(date(raw?.effectiveFrom) ? { effectiveFrom: date(raw?.effectiveFrom) } : {}),
      ...(raw?.effectiveTo === null
        ? { effectiveTo: null }
        : date(raw?.effectiveTo)
          ? { effectiveTo: date(raw?.effectiveTo) }
          : {}),
      ...(typeof raw?.versionGroupId === 'string' ? { versionGroupId: raw.versionGroupId } : {}),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function catalogMedicines(payload: unknown): CatalogMedicine[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter(
    (row): row is CatalogMedicine =>
      isRecord(row) &&
      typeof row.id === 'string' &&
      typeof row.productName === 'string' &&
      Array.isArray(row.presentations)
  );
}

function pricedLots(payload: unknown): PricedLot[] {
  if (!Array.isArray(payload)) return [];
  return payload.filter(
    (row): row is PricedLot =>
      isRecord(row) &&
      typeof row.id === 'string' &&
      typeof row.packLevelId === 'string' &&
      Number.isSafeInteger(row.unitsPerPack) &&
      (row.unitsPerPack as number) > 0 &&
      Number.isSafeInteger(row.printedMrpMinor) &&
      (row.printedMrpMinor as number) > 0
  );
}

function usable(snapshot: StoredCounterSnapshot | undefined, nowMs: number): boolean {
  return Boolean(
    snapshot &&
    snapshot.verified &&
    Date.parse(snapshot.envelope.issuedAt) <= nowMs &&
    Date.parse(snapshot.envelope.expiresAt) > nowMs
  );
}

function snapshotOf(state: CounterRuntimeState, kind: PharmacyOfflineSnapshotKind) {
  return state.catalog?.snapshots.find((snapshot) => snapshot.envelope.kind === kind);
}

/** Every lot this counter could offer offline right now, by medicine name. */
export function offlineCatalogueRows(
  state: CounterRuntimeState,
  nowMs: number
): OfflineCatalogueRow[] {
  return offlineSaleRows(state, nowMs).map((row) => ({
    inventoryLotId: row.inventoryLotId,
    stockLocationId: row.stockLocationId,
    medicineId: row.medicineId,
    medicineName: row.medicineName,
    presentation: row.presentation,
    unitsPerPack: row.unitsPerPack,
    packPriceMinor: row.packPriceMinor,
    unitsLeft: row.unitsLeft,
    expiresAt: row.expiresAt,
  }));
}

/**
 * DEV-957 phase 2: the same rows as `offlineCatalogueRows`, with the sale units, the
 * rounding increment and the identifiers an offline sale line needs.
 */
export function offlineSaleRows(state: CounterRuntimeState, nowMs: number): OfflineSaleRow[] {
  return signedLotRows(state, nowMs, 'QUOTA');
}

/**
 * Review round 2: the offline price check while offline cash selling is off. No stock is
 * set aside then, so it lists every lot of the signed price list (one row per lot, not per
 * shelf location) with no units to sell: `unitsLeft` is 0 and nothing can be added to a
 * bill from it.
 */
export function offlinePriceCheckRows(state: CounterRuntimeState, nowMs: number): OfflineSaleRow[] {
  return signedLotRows(state, nowMs, 'PRICE_LIST');
}

function signedLotRows(
  state: CounterRuntimeState,
  nowMs: number,
  source: 'QUOTA' | 'PRICE_LIST'
): OfflineSaleRow[] {
  const catalog = snapshotOf(state, 'CATALOG');
  const prices = snapshotOf(state, 'PRICES');
  if (!usable(catalog, nowMs) || !usable(prices, nowMs)) return [];
  const recalled = new Set<string>();
  for (const snapshot of state.catalog?.snapshots ?? [])
    for (const lotId of snapshot.envelope.safetyLease.recalledBatchIds) recalled.add(lotId);
  for (const event of state.queue?.safetyLeaseEvents ?? [])
    for (const lotId of event.recalledBatchIds ?? []) recalled.add(lotId);

  const byPackLevel = new Map<
    string,
    { medicine: CatalogMedicine; presentation: CatalogPresentation }
  >();
  for (const medicine of catalogMedicines(catalog!.payload))
    for (const presentation of medicine.presentations)
      for (const packLevel of Array.isArray(presentation.packLevels) ? presentation.packLevels : [])
        if (isRecord(packLevel) && typeof packLevel.id === 'string')
          byPackLevel.set(packLevel.id, { medicine, presentation });
  const lots = new Map(pricedLots(prices!.payload).map((lot) => [lot.id, lot]));

  const rows: OfflineSaleRow[] = [];
  const buckets: CounterQuota[] =
    source === 'QUOTA'
      ? ((state.queue?.quotas ?? []) as CounterQuota[])
      : [...lots.keys()].map((inventoryLotId) => ({
          inventoryLotId,
          stockLocationId: '',
          quotaUnits: 0,
          consumedUnits: 0,
        }));
  for (const quota of buckets) {
    const unitsLeft = quota.quotaUnits - quota.consumedUnits;
    if (!Number.isSafeInteger(unitsLeft) || (source === 'QUOTA' && unitsLeft <= 0)) continue;
    const lot = lots.get(quota.inventoryLotId);
    if (!lot || recalled.has(lot.id)) continue;
    const expiresAtMs = lot.receivedExpiresAt ? Date.parse(lot.receivedExpiresAt) : NaN;
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue;
    const listed = byPackLevel.get(lot.packLevelId);
    if (!listed) continue;
    const rounding = lot.roundingIncrementMinor;
    rows.push({
      inventoryLotId: lot.id,
      stockLocationId: quota.stockLocationId,
      medicineId: listed.medicine.id,
      medicineName: listed.medicine.productName,
      presentationId: listed.presentation.id,
      presentation: listed.presentation.presentation,
      packLevelId: lot.packLevelId,
      dosageForm:
        typeof listed.presentation.dosageForm === 'string' ? listed.presentation.dosageForm : null,
      unitsPerPack: lot.unitsPerPack,
      packPriceMinor: lot.printedMrpMinor,
      roundingIncrementMinor:
        Number.isSafeInteger(rounding) && (rounding as number) > 0 ? (rounding as number) : null,
      saleUnits: markUnsellableSaleUnits(offlineSaleUnits(listed.presentation, lot, nowMs), {
        printedMrpMinor: lot.printedMrpMinor,
        unitsPerPack: lot.unitsPerPack,
        roundingIncrementMinor:
          Number.isSafeInteger(rounding) && (rounding as number) > 0
            ? (rounding as number)
            : undefined,
      }),
      batchNumber: typeof lot.batchNumber === 'string' && lot.batchNumber ? lot.batchNumber : null,
      unitsLeft,
      expiresAt: lot.receivedExpiresAt!,
    });
  }
  return rows.sort(
    (a, b) =>
      a.medicineName.localeCompare(b.medicineName) ||
      a.expiresAt.localeCompare(b.expiresAt) ||
      a.inventoryLotId.localeCompare(b.inventoryLotId)
  );
}

/** A name search over the offline rows: two characters at least, at most `limit` hits. */
export function searchOfflineCatalogue<Row extends OfflineCatalogueRow>(
  rows: readonly Row[],
  query: string,
  limit = 20
): Row[] {
  if (!Number.isInteger(limit) || limit < 0) return [];
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length < 2) return [];
  return rows
    .filter((row) => row.medicineName.toLocaleLowerCase().includes(needle))
    .slice(0, limit);
}

export type CounterOfflineReadiness = {
  /** Every snapshot a cash sale needs is installed, verified and in its window. */
  snapshotsReady: boolean;
  /** When the oldest of those snapshots was signed, or null when there are none. */
  priceListIssuedAt: string | null;
  /** When the first of them stops being valid, or null when there are none. */
  offlineUntil: string | null;
  receiptNumbersLeft: number;
  /** Medicines (lots) this counter may still sell offline. */
  itemsAvailable: number;
  /** Prepared: receipt numbers and stock quota are both held. */
  prepared: boolean;
};

export function counterOfflineReadiness(
  state: CounterRuntimeState,
  nowMs: number
): CounterOfflineReadiness {
  const needed = OFFLINE_SALE_SNAPSHOT_KINDS.map((kind) => snapshotOf(state, kind));
  const held = needed.filter((snapshot): snapshot is StoredCounterSnapshot => Boolean(snapshot));
  const issued = held.map((snapshot) => snapshot.envelope.issuedAt).sort();
  const expiries = held.map((snapshot) => snapshot.envelope.expiresAt).sort();
  const receiptNumbersLeft = (state.queue?.leases ?? []).reduce(
    (total, lease) => total + Math.max(0, lease.blockEnd - lease.nextNumber + 1),
    0
  );
  const itemsAvailable = offlineCatalogueRows(state, nowMs).length;
  return {
    snapshotsReady: needed.every((snapshot) => usable(snapshot, nowMs)),
    priceListIssuedAt: issued[0] ?? null,
    offlineUntil: expiries[0] ?? null,
    receiptNumbersLeft,
    itemsAvailable,
    prepared: receiptNumbersLeft > 0 && itemsAvailable > 0,
  };
}
