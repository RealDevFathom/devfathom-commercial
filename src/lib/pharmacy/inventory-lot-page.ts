import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  INVENTORY_LOT_MAX_PAGE,
  INVENTORY_LOT_PAGE_MAX,
  INVENTORY_LOT_PAGE_SIZE,
  type InventoryLotPageInput,
  type InventoryLotSort,
  type InventoryLotStatus,
} from './inventory-lot-page-input';
import { stockGtinCodes } from './stock-gtin';

export * from './inventory-lot-page-input';

type Scope = { organizationId: string; branchId: string };

export type NormalizedInventoryLotPageInput = {
  page: number;
  pageSize: number;
  search: string;
  status: InventoryLotStatus;
  sort: InventoryLotSort;
  locationId: string | null;
  medicineId: string | null;
};

/** Clamp every caller-supplied value so a page can never exceed the hard maximum. */
export function normalizeInventoryLotPageInput(
  input: InventoryLotPageInput = {}
): NormalizedInventoryLotPageInput {
  const size = Number.isFinite(input.pageSize) ? Math.trunc(input.pageSize!) : null;
  const page = Number.isFinite(input.page) ? Math.trunc(input.page!) : 1;
  return {
    page: Math.min(Math.max(page, 1), INVENTORY_LOT_MAX_PAGE),
    pageSize: Math.min(Math.max(size ?? INVENTORY_LOT_PAGE_SIZE, 1), INVENTORY_LOT_PAGE_MAX),
    search: (input.search ?? '').trim().slice(0, 100),
    status: input.status ?? 'all',
    sort: input.sort ?? 'expiry',
    locationId: input.locationId || null,
    medicineId: input.medicineId || null,
  };
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (match) => `\\${match}`);

function dispositions(values: readonly string[]) {
  return Prisma.join(values.map((value) => Prisma.sql`${value}::"PharmacyStockDisposition"`));
}

// What a query needs joined to the lots. The batch carries the expiry and state, the medicine the
// names; a query that filters or orders on neither does not pay for the join.
function joins(
  input: NormalizedInventoryLotPageInput,
  ordered: boolean
): { batch: boolean; medicine: boolean } {
  const medicine = input.search !== '' || (ordered && input.sort === 'medicine');
  return {
    medicine,
    batch:
      medicine ||
      (ordered && input.sort === 'expiry') ||
      input.status === 'sellable' ||
      input.status === 'expired' ||
      input.medicineId !== null,
  };
}

function fromClause(input: NormalizedInventoryLotPageInput, ordered: boolean): Prisma.Sql {
  const { batch, medicine } = joins(input, ordered);
  return Prisma.sql`FROM "pharmacy_inventory_lots" l
  ${
    batch
      ? Prisma.sql`JOIN "pharmacy_manufacturing_batches" b
    ON b."organizationId" = l."organizationId" AND b."id" = l."manufacturingBatchId"`
      : Prisma.empty
  }
  ${
    medicine
      ? Prisma.sql`JOIN "pharmacy_medicines" m
    ON m."organizationId" = b."organizationId" AND m."id" = b."medicineId"`
      : Prisma.empty
  }`;
}

function holds(values: readonly string[] | null, locationId: string | null, scope?: Scope) {
  const parts = scope
    ? [
        Prisma.sql`bal."organizationId" = ${scope.organizationId}`,
        Prisma.sql`bal."branchId" = ${scope.branchId}`,
      ]
    : [
        Prisma.sql`bal."organizationId" = l."organizationId"`,
        Prisma.sql`bal."branchId" = l."branchId"`,
        Prisma.sql`bal."inventoryLotId" = l."id"`,
      ];
  if (values) {
    parts.push(Prisma.sql`bal."disposition" IN (${dispositions(values)})`);
    parts.push(Prisma.sql`bal."onHandUnits" > 0`);
  }
  if (locationId) parts.push(Prisma.sql`bal."stockLocationId" = ${locationId}`);
  const balances = Prisma.sql`FROM "pharmacy_stock_balances" bal WHERE ${Prisma.join(parts, ' AND ')}`;
  if (!scope) return Prisma.sql`EXISTS (SELECT 1 ${balances})`;
  // The cross-table text match has to visit candidate lots anyway. IS TRUE keeps this as
  // a membership subplan (which PostgreSQL can hash once) rather than a semi-join that can
  // drive the search from balances and repeat a lot index lookup for each stocked lot.
  return Prisma.sql`(l."id" IN (SELECT bal."inventoryLotId" ${balances})) IS TRUE`;
}

/**
 * The WHERE conditions. Organisation and branch always come first. `now` is the single instant
 * that decides "expired", so the list and its totals agree. An unrecorded expiry (NULL) is never
 * treated as expired, matching `hasKnownExpiryPassed`.
 */
export function inventoryLotConditions(
  scope: Scope,
  input: NormalizedInventoryLotPageInput,
  now: Date
): Prisma.Sql[] {
  const where = [
    Prisma.sql`l."organizationId" = ${scope.organizationId}`,
    Prisma.sql`l."branchId" = ${scope.branchId}`,
  ];
  const { status, locationId } = input;
  // An explicit medicine already gives the planner a selective indexed path into its lots.
  const stock = (values: readonly string[] | null) =>
    holds(values, locationId, input.search && !input.medicineId ? scope : undefined);
  if (status === 'sellable') {
    where.push(stock(['AVAILABLE']));
    where.push(Prisma.sql`(b."expiresAt" IS NULL OR b."expiresAt" > ${now})`);
  } else if (status === 'expired') {
    where.push(stock(['AVAILABLE']));
    where.push(Prisma.sql`b."expiresAt" <= ${now}`);
  } else if (status === 'quarantined') where.push(stock(['QUARANTINE']));
  else if (status === 'damaged') where.push(stock(['DAMAGED']));
  else if (status === 'held') where.push(stock(['QUARANTINE', 'DAMAGED']));
  else if (status === 'available') where.push(stock(['AVAILABLE']));
  else if (status === 'stocked') where.push(stock(['AVAILABLE', 'QUARANTINE', 'DAMAGED']));
  else if (locationId) where.push(stock(null));
  if (input.medicineId) where.push(Prisma.sql`b."medicineId" = ${input.medicineId}`);
  if (input.search) {
    const like = `%${escapeLike(input.search)}%`;
    const codes = stockGtinCodes(input.search);
    // Match the received pack, never all lots of its medicine. Membership keeps each lot
    // unique even when a catalogue records both the printed code and its GS1-padded form.
    const barcode = codes.length
      ? Prisma.sql`OR (l."packLevelId", b."medicineId") IN (
          SELECT p."id", pr."medicineId" FROM "pharmacy_medicine_barcodes" bc
          JOIN "pharmacy_pack_levels" p ON p."organizationId" = bc."organizationId"
            AND p."id" = bc."packLevelId" AND p."presentationId" = bc."presentationId"
          JOIN "pharmacy_presentations" pr ON pr."organizationId" = bc."organizationId"
            AND pr."id" = bc."presentationId"
          WHERE bc."organizationId" = ${scope.organizationId}
            AND bc."type" IN ('GTIN', 'MANUFACTURER')
            AND bc."normalizedCode" IN (${Prisma.join(codes)})
            AND p."effectiveFrom" <= ${now} AND (p."effectiveTo" IS NULL OR p."effectiveTo" > ${now})
        )`
      : Prisma.empty;
    where.push(
      Prisma.sql`(m."productName" ILIKE ${like} OR m."brandName" ILIKE ${like}
        OR b."batchNumber" ILIKE ${like} OR l."supplierName" ILIKE ${like} ${barcode})`
    );
  }
  return where;
}

/** Every order ends in the lot id, so no two pages overlap and none skips a row. */
export function inventoryLotOrder(sort: InventoryLotSort): Prisma.Sql {
  if (sort === 'medicine')
    return Prisma.sql`m."productName" ASC, b."expiresAt" ASC, l."createdAt" ASC, l."id" ASC`;
  if (sort === 'received') return Prisma.sql`l."createdAt" DESC, l."id" DESC`;
  return Prisma.sql`b."expiresAt" ASC, l."createdAt" ASC, l."id" ASC`;
}

export function buildInventoryLotCountQuery(
  scope: Scope,
  input: NormalizedInventoryLotPageInput,
  now: Date
): Prisma.Sql {
  return Prisma.sql`SELECT count(*)::int AS "total" ${fromClause(input, false)}
    WHERE ${Prisma.join(inventoryLotConditions(scope, input, now), ' AND ')}`;
}

/**
 * Deepest offset for which the default list is read in index order. Past it the planner's own
 * join order is cheaper, because index order must walk every batch before the offset.
 */
export const INVENTORY_LOT_STREAMING_MAX_OFFSET = 2_000;
/**
 * Index order walks the organisation's batches, so it pays only when the branch holds most of
 * them. A smaller branch is cheaper read the planner's way.
 */
export const INVENTORY_LOT_STREAMING_MIN_TOTAL = 10_000;

/**
 * The default list (earliest expiry first, every sellable lot or every lot) near its start is read
 * batch by batch in expiry order and stops at the page size, so it touches only the batches it
 * shows. The planner would rather hash every lot of the branch and sort them: row-level security
 * hides the selectivity of the organisation and branch tests from its estimates. A lateral read
 * with OFFSET 0 pins the nested-loop shape and uses existing indexes
 * (batch organisation + expiry, lot organisation + branch + batch). Filters that can match few
 * lots keep the planner's own shape.
 */
export function readsInIndexOrder(input: NormalizedInventoryLotPageInput, page: number): boolean {
  return (
    input.sort === 'expiry' &&
    (input.status === 'all' || input.status === 'sellable') &&
    input.search === '' &&
    input.locationId === null &&
    input.medicineId === null &&
    (page - 1) * input.pageSize <= INVENTORY_LOT_STREAMING_MAX_OFFSET
  );
}

export function buildInventoryLotIdsQuery(
  scope: Scope,
  input: NormalizedInventoryLotPageInput,
  now: Date,
  page: number,
  streaming = false
): Prisma.Sql {
  const limit = Prisma.sql`LIMIT ${input.pageSize} OFFSET ${(page - 1) * input.pageSize}`;
  if (streaming && readsInIndexOrder(input, page)) {
    const lotWhere = [
      Prisma.sql`l."organizationId" = b."organizationId"`,
      Prisma.sql`l."branchId" = ${scope.branchId}`,
      Prisma.sql`l."manufacturingBatchId" = b."id"`,
    ];
    const batchWhere = [Prisma.sql`b."organizationId" = ${scope.organizationId}`];
    if (input.status === 'sellable') {
      lotWhere.push(holds(['AVAILABLE'], null));
      batchWhere.push(Prisma.sql`(b."expiresAt" IS NULL OR b."expiresAt" > ${now})`);
    }
    return Prisma.sql`SELECT l."id" AS "id", NULL::int AS "total"
      FROM "pharmacy_manufacturing_batches" b
      CROSS JOIN LATERAL (
        SELECT l."id", l."createdAt" FROM "pharmacy_inventory_lots" l
        WHERE ${Prisma.join(lotWhere, ' AND ')} OFFSET 0
      ) l
      WHERE ${Prisma.join(batchWhere, ' AND ')}
      ORDER BY b."expiresAt" ASC, l."createdAt" ASC, l."id" ASC
      ${limit}`;
  }
  // The window count rides on the same pass over the matching lots, so a filtered or deep page
  // does not scan them twice.
  return Prisma.sql`SELECT l."id" AS "id", (count(*) OVER ())::int AS "total"
    ${fromClause(input, true)}
    WHERE ${Prisma.join(inventoryLotConditions(scope, input, now), ' AND ')}
    ORDER BY ${inventoryLotOrder(input.sort)}
    ${limit}`;
}

const include = (scope: Scope) =>
  ({
    batch: {
      include: {
        medicine: {
          select: {
            productName: true,
            brandName: true,
            strengths: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: { value: true, unit: true, ingredient: { select: { name: true } } },
            },
          },
        },
      },
    },
    balances: { include: { location: true } },
    // DEV-727: the received pack hierarchy, so stock reads as boxes + strips.
    packLevel: {
      select: {
        presentation: {
          select: {
            dosageForm: true,
            packLevels: {
              where: { organizationId: scope.organizationId },
              select: { id: true, level: true, parentPackLevelId: true, unitsPerParent: true },
            },
          },
        },
      },
    },
  }) satisfies Prisma.PharmacyInventoryLotInclude;

export type InventoryLotRow = Prisma.PharmacyInventoryLotGetPayload<{
  include: ReturnType<typeof include>;
}>;

export type InventoryLotPage = {
  rows: InventoryLotRow[];
  total: number;
  hasMore: boolean;
  page: number;
  pageCount: number;
  pageSize: number;
};

/**
 * One page of a branch's lots, filtered and ordered in the database. The server reads the
 * matching count plus at most `pageSize` (hard maximum 100) lots, never the whole branch.
 * Paging is by page number (offset): the screen links to numbered pages like the loyalty ledger.
 */
export function readInventoryLotPage(
  db: ScopedDb,
  scope: Scope,
  input: InventoryLotPageInput = {},
  now: Date = new Date()
): Promise<InventoryLotPage> {
  const normalized = normalizeInventoryLotPageInput(input);
  return db.$transaction(
    async (tx) => {
      const run = (page: number, streaming: boolean) =>
        tx.$queryRaw<{ id: string; total: number | null }[]>(
          buildInventoryLotIdsQuery(scope, normalized, now, page, streaming)
        );
      const count = async () =>
        (
          await tx.$queryRaw<{ total: number }[]>(
            buildInventoryLotCountQuery(scope, normalized, now)
          )
        )[0].total;
      let total: number;
      let page = normalized.page;
      let found: { id: string; total: number | null }[];
      if (readsInIndexOrder(normalized, page)) {
        // Count first: only a branch holding most of the organisation's batches reads in index order.
        total = await count();
        page = Math.min(page, Math.max(1, Math.ceil(total / normalized.pageSize)));
        found = total ? await run(page, total >= INVENTORY_LOT_STREAMING_MIN_TOTAL) : [];
      } else {
        found = await run(page, false);
        if (found.length) total = found[0].total!;
        else if (page === 1) total = 0;
        else {
          // Past the last page: clamp to it, as the numbered pager does.
          total = await count();
          page = Math.min(page, Math.max(1, Math.ceil(total / normalized.pageSize)));
          found = total ? await run(page, false) : [];
        }
      }
      const pageCount = Math.max(1, Math.ceil(total / normalized.pageSize));
      const ids = found.map((row) => row.id);
      const lots = ids.length
        ? await tx.pharmacyInventoryLot.findMany({
            where: { ...scope, id: { in: ids } },
            include: include(scope),
          })
        : [];
      const byId = new Map(lots.map((lot) => [lot.id, lot]));
      const rows = ids.flatMap((id) => byId.get(id) ?? []);
      return {
        rows,
        total,
        hasMore: page < pageCount,
        page,
        pageCount,
        pageSize: normalized.pageSize,
      };
    },
    { isolationLevel: 'RepeatableRead' }
  );
}

export type InventoryStockTotals = {
  /** Available units on lots that may be sold: active batch, known expiry not passed. */
  sellableUnits: number;
  /** Available units on active-batch lots whose known expiry has passed. */
  expiredUnits: number;
  /**
   * Units held in any disposition other than available, plus every unit on a batch that is
   * recalled or quarantined (it cannot be sold, whatever its shelf disposition says).
   */
  heldUnits: number;
  /** The part of the held units that sits on a recalled batch. */
  recalledUnits: number;
};

/** Unit totals for the whole branch, computed by one aggregate query. */
export async function readInventoryStockTotals(
  db: ScopedDb,
  scope: Scope,
  now: Date = new Date()
): Promise<InventoryStockTotals> {
  const [row] = await db.$queryRaw<
    {
      sellable: bigint | null;
      expired: bigint | null;
      held: bigint | null;
      recalled: bigint | null;
    }[]
  >(Prisma.sql`SELECT
      sum(bal."onHandUnits") FILTER (WHERE bal."disposition" = 'AVAILABLE' AND bal."onHandUnits" > 0
        AND b."state" = 'ACTIVE'
        AND (b."expiresAt" IS NULL OR b."expiresAt" > ${now})) AS "sellable",
      sum(bal."onHandUnits") FILTER (WHERE bal."disposition" = 'AVAILABLE' AND bal."onHandUnits" > 0
        AND b."state" = 'ACTIVE'
        AND b."expiresAt" <= ${now}) AS "expired",
      sum(bal."onHandUnits") FILTER (WHERE bal."disposition" <> 'AVAILABLE'
        OR (bal."onHandUnits" > 0 AND b."state" <> 'ACTIVE')) AS "held",
      sum(bal."onHandUnits") FILTER (WHERE b."state" = 'RECALLED' AND bal."onHandUnits" > 0)
        AS "recalled"
    FROM "pharmacy_stock_balances" bal
    JOIN "pharmacy_inventory_lots" l
      ON l."organizationId" = bal."organizationId" AND l."branchId" = bal."branchId"
      AND l."id" = bal."inventoryLotId"
    JOIN "pharmacy_manufacturing_batches" b
      ON b."organizationId" = l."organizationId" AND b."id" = l."manufacturingBatchId"
    WHERE bal."organizationId" = ${scope.organizationId} AND bal."branchId" = ${scope.branchId}`);
  return {
    sellableUnits: Number(row?.sellable ?? 0),
    expiredUnits: Number(row?.expired ?? 0),
    heldUnits: Number(row?.held ?? 0),
    recalledUnits: Number(row?.recalled ?? 0),
  };
}

export type DraftLot = {
  id: string;
  medicineId: string;
  packLevelId: string;
  unitsPerPack: number;
};

/**
 * For each medicine with an open stock signal, the lot a draft receipt should copy its pack from:
 * the last available lot in earliest-expiry order, which is what the full read used to leave in
 * its by-medicine map. Reads one row per medicine, not the branch's lots.
 */
export async function readDraftLotsByMedicine(
  db: ScopedDb,
  scope: Scope,
  medicineIds: readonly string[]
): Promise<Map<string, DraftLot>> {
  if (!medicineIds.length) return new Map();
  const rows = await db.$queryRaw<DraftLot[]>(
    Prisma.sql`SELECT DISTINCT ON (b."medicineId") l."id" AS "id", b."medicineId" AS "medicineId",
        l."packLevelId" AS "packLevelId", l."unitsPerPack" AS "unitsPerPack"
      ${fromClause(normalizeInventoryLotPageInput({ sort: 'expiry' }), true)}
      WHERE l."organizationId" = ${scope.organizationId} AND l."branchId" = ${scope.branchId}
        AND b."medicineId" IN (${Prisma.join([...medicineIds])})
        AND ${holds(['AVAILABLE'], null)}
      ORDER BY b."medicineId", b."expiresAt" DESC NULLS FIRST, l."createdAt" DESC, l."id" DESC`
  );
  return new Map(rows.map((row) => [row.medicineId, row]));
}
