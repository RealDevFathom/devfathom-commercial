/**
 * PH-MIG / MIG-01, MIG-02 — the source profiler contract and the single
 * exception-deriving pass every adapter shares.
 *
 * READ-ONLY BY CONSTRUCTION. A profiler receives an already-parsed `SourceTable`
 * and returns a plain result object. Nothing in this file, or in any adapter
 * implementing `SourceProfiler`, can open, write, move, or re-encode the source
 * file — MIG-01's "source never modified" is a property of the shape, not a rule
 * someone has to remember.
 *
 * NOTHING IS SILENTLY DEFAULTED. `deriveExceptions` is the only place a missing
 * or unreadable value is handled, and the only thing it can do with one is emit
 * an exception row. There is no fallback constant anywhere in this module.
 */
import { MIGRATION_TARGET_KEYS, naturalKey, type MigrationTargetKey } from './mapping-targets';
import {
  isBlank,
  readExpiryDate,
  readMoneyMinor,
  readPackFactor,
  isStrengthPackLabel,
  isMeasuredPackLabel,
  readQuantity,
  readText,
  type SourceTable,
} from './source-values';
import { expiryInstant } from '../stock-ledger';
import { hasKnownExpiryPassed } from '../unrecorded-batch';

export type MigrationSourceKind = 'ABUZAR' | 'EXCEL_CSV' | 'TALLY_XML' | 'MARG_EXCEL';

export type ExceptionBucket =
  | 'MISSING_BATCH'
  | 'MISSING_EXPIRY'
  | 'EXPIRED_STOCK'
  | 'MISSING_MRP'
  | 'UNIT_AMBIGUOUS'
  | 'DUPLICATE_PRODUCT'
  | 'PARTY_UNMATCHED'
  | 'BALANCE_MISMATCH';

export type ExceptionSeverity = 'BLOCKING' | 'WARNING';

/**
 * Severity is a property of the bucket, not of the row, so a workbench queue
 * sorts identically across sources and adapters cannot quietly downgrade their
 * own defects.
 *
 * BLOCKING means the value cannot be invented and the import cannot proceed
 * until a human supplies or waives it. PARTY_UNMATCHED is the one WARNING: an
 * unrecognised supplier is created on acceptance, which loses no money and
 * misstates no stock.
 */
export const EXCEPTION_SEVERITY: Readonly<Record<ExceptionBucket, ExceptionSeverity>> = {
  MISSING_BATCH: 'BLOCKING',
  MISSING_EXPIRY: 'BLOCKING',
  EXPIRED_STOCK: 'BLOCKING',
  MISSING_MRP: 'BLOCKING',
  UNIT_AMBIGUOUS: 'BLOCKING',
  DUPLICATE_PRODUCT: 'BLOCKING',
  PARTY_UNMATCHED: 'WARNING',
  BALANCE_MISMATCH: 'BLOCKING',
};

/** The logical columns a profiler locates. Every one is optional in a source. */
export type SourceField =
  | 'sourceKey'
  | 'product'
  | 'pack'
  | 'barcode'
  | 'batch'
  | 'expiry'
  | 'mrp'
  | 'cost'
  | 'quantity'
  | 'supplier'
  | 'customer'
  | 'balance';

/** Logical field → zero-based index into `SourceTable.headers`. */
export type ColumnMap = Partial<Record<SourceField, number>>;

/**
 * The adapter interface. An incumbent format is implemented by supplying
 * `resolveColumns`; the derivation below is shared so that two adapters cannot
 * disagree about what "missing MRP" means.
 */
export interface SourceProfiler {
  readonly kind: MigrationSourceKind;
  /**
   * Recorded on every batch. Bump it when a column map or a parsing rule
   * changes, so a re-profile that produces different rows is attributable.
   */
  readonly version: string;
  /** `null` when this table is not the format the adapter recognises. */
  resolveColumns(table: SourceTable): ColumnMap | null;
  /**
   * Optional. For a format that legitimately lists one product once per batch
   * (Tally batch allocations, Marg Batch Stock), returns the part of a row's
   * identity BEYOND its product natural key, so two batches of one product are
   * not reported as DUPLICATE_PRODUCT. Two rows with the same natural key AND
   * the same discriminator are still duplicates. Absent means the natural key
   * alone decides, which is the original behaviour for every existing adapter.
   */
  duplicateDiscriminator?(row: ProfiledRow): string;
  /**
   * DEV-927 — the owner's rule for old-system stock (as DEV-853 applies it to
   * opening stock): a BLANK batch number or expiry is "not recorded", not a
   * defect, so it raises no exception and the row stays importable and
   * sellable. An expiry that is present but unreadable still raises
   * MISSING_EXPIRY, and a known expiry that has passed raises EXPIRED_STOCK,
   * both BLOCKING. Absent keeps the original rule for that adapter (a blank
   * batch or expiry is BLOCKING).
   */
  readonly unrecordedBatchAndExpiry?: 'NOT_RECORDED';
}

export type ProfiledRow = {
  sourceKey: string;
  rowNumber: number;
  rawPayload: Record<string, string>;
  targetModelKey: MigrationTargetKey;
  targetNaturalKey: string | null;
  productName: string | null;
  packLabel: string | null;
  packFactor: bigint | null;
  barcode: string | null;
  batchNumber: string | null;
  expiryDate: Date | null;
  mrpMinor: bigint | null;
  costMinor: bigint | null;
  quantityCanonical: bigint | null;
  supplierName: string | null;
  customerName: string | null;
  balanceMinor: bigint | null;
};

/**
 * The batch part of a row's duplicate identity for a format that lists one
 * product once per batch. DEV-853: rows with no batch number are told apart by
 * their expiry instead, so two unrecorded-batch lots of one item with
 * different expiries are not reported as a duplicate.
 */
export function batchIdentity(row: Pick<ProfiledRow, 'batchNumber' | 'expiryDate'>): string {
  const batch = (row.batchNumber ?? '').toLowerCase();
  return batch || `\u0000expiry:${row.expiryDate?.toISOString().slice(0, 10) ?? ''}`;
}

export type ProfiledException = {
  /** Index into `ProfileResult.rows`, or `null` for a batch-level exception. */
  rowIndex: number | null;
  bucket: ExceptionBucket;
  severity: ExceptionSeverity;
  detail: string;
};

export type ProfileResult = {
  columnMap: ColumnMap;
  quantityUnit: QuantityUnit | null;
  /** Header of the mapped quantity column, or null when none is mapped. */
  quantityColumn: string | null;
  rows: ProfiledRow[];
  exceptions: ProfiledException[];
};

/**
 * Facts the receiving organization already knows, used for the two buckets that
 * cannot be decided from the source alone. Party facts are optional: absent
 * context means those buckets are not evaluated, never that they passed.
 * A missing quantity choice always leaves product quantities unresolved.
 */
export type ProfileContext = {
  /** Natural keys of parties that already exist, from `naturalKey(PARTY, …)`. */
  knownPartyKeys?: ReadonlySet<string>;
  /** Party natural key → the balance the pharmacy's own statement declares. */
  declaredPartyBalanceMinor?: ReadonlyMap<string, bigint>;
  /**
   * Column-mapping choice: what the quantity column counts. With a quantity
   * column mapped, no choice leaves canonical quantities null and raises
   * UNIT_AMBIGUOUS; a sheet with no quantity column has nothing to choose. PACKS converts by
   * the row's pack factor. The choice is stored on the batch, never in row evidence.
   */
  quantityUnit?: QuantityUnit;
  /**
   * The instant a known expiry is judged against, for adapters that follow the
   * not-recorded rule. Defaults to the time of profiling.
   */
  asOf?: Date;
};

export type QuantityUnit = 'UNITS' | 'PACKS';

export class UnrecognisedSourceError extends Error {
  constructor(kind: MigrationSourceKind) {
    super(`The supplied table does not match the ${kind} source format.`);
    this.name = 'UnrecognisedSourceError';
  }
}

/**
 * Profile one table. Pure: same table in, same result out, no I/O.
 *
 * @throws {UnrecognisedSourceError} when the adapter does not recognise the
 * table. Refusing is the honest outcome — profiling an unrecognised sheet with a
 * partial column map would report confident nonsense.
 */
export function profileTable(
  profiler: SourceProfiler,
  table: SourceTable,
  context: ProfileContext = {}
): ProfileResult {
  const columnMap = profiler.resolveColumns(table);
  if (!columnMap) throw new UnrecognisedSourceError(profiler.kind);

  const quantityUnit =
    context.quantityUnit === 'PACKS' || context.quantityUnit === 'UNITS'
      ? context.quantityUnit
      : null;
  const rows = table.rows.map((cells, index) =>
    buildRow(table, columnMap, cells, index, quantityUnit)
  );
  const exceptions = deriveExceptions(rows, table, columnMap, context, profiler);

  const quantityIndex = columnMap.quantity;
  const quantityColumn =
    quantityIndex === undefined ? null : (table.headers[quantityIndex] ?? null);
  return { columnMap, quantityUnit, quantityColumn, rows, exceptions };
}

function cellAt(
  columnMap: ColumnMap,
  cells: readonly string[],
  field: SourceField
): string | undefined {
  const index = columnMap[field];
  return index === undefined ? undefined : cells[index];
}

/**
 * One distinct `rawPayload` key per header position. A repeated header keeps its
 * first occurrence as-is and suffixes the later ones (`Qty`, `Qty (2)`, `Qty (3)`),
 * skipping any suffix a real header already uses, so no column's cells are ever
 * overwritten and every original header text that was unique stays unchanged.
 */
function rawPayloadKeys(headers: readonly string[]): string[] {
  const taken = new Set(headers);
  const seen = new Set<string>();
  return headers.map((header) => {
    if (!seen.has(header)) {
      seen.add(header);
      return header;
    }
    let n = 2;
    while (taken.has(`${header} (${n})`) || seen.has(`${header} (${n})`)) n += 1;
    const key = `${header} (${n})`;
    seen.add(key);
    return key;
  });
}

function buildRow(
  table: SourceTable,
  columnMap: ColumnMap,
  cells: readonly string[],
  index: number,
  quantityUnit: QuantityUnit | null
): ProfiledRow {
  const rawPayload: Record<string, string> = {};
  rawPayloadKeys(table.headers).forEach((key, position) => {
    rawPayload[key] = cells[position] ?? '';
  });

  const productName = readText(cellAt(columnMap, cells, 'product'));
  const packLabel = readText(cellAt(columnMap, cells, 'pack'));
  const barcode = readText(cellAt(columnMap, cells, 'barcode'));
  const supplierName = readText(cellAt(columnMap, cells, 'supplier'));
  const customerName = readText(cellAt(columnMap, cells, 'customer'));
  const balanceMinor = readMoneyMinor(cellAt(columnMap, cells, 'balance'));

  // The incumbent's own row identity when it exports one; otherwise the sheet
  // position, which is stable for a given file and is what MIG-01 requires the
  // imported row to keep.
  const rowNumber = index + 1;
  const sourceKey = readText(cellAt(columnMap, cells, 'sourceKey')) ?? `row:${rowNumber}`;

  const targetModelKey = classify({
    productName,
    supplierName,
    customerName,
    balanceMinor,
    columnMap,
  });

  const packFactor = readPackFactor(cellAt(columnMap, cells, 'pack'));
  const sourceQuantity = readQuantity(cellAt(columnMap, cells, 'quantity'));
  // A pack count is only convertible with a known units-per-pack factor; never assume 1,
  // and never read a dosage strength such as "500mg" as one.
  const conversionFactor = isStrengthPackLabel(cellAt(columnMap, cells, 'pack'))
    ? null
    : packFactor;
  const quantityCanonical =
    sourceQuantity === null || quantityUnit === null
      ? null
      : quantityUnit === 'PACKS'
        ? conversionFactor === null
          ? null
          : sourceQuantity * conversionFactor
        : sourceQuantity;

  return {
    sourceKey,
    rowNumber,
    rawPayload,
    targetModelKey,
    targetNaturalKey: deriveNaturalKey(targetModelKey, {
      productName,
      packLabel,
      barcode,
      supplierName,
      customerName,
    }),
    productName,
    packLabel,
    packFactor,
    barcode,
    batchNumber: readText(cellAt(columnMap, cells, 'batch')),
    expiryDate: readExpiryDate(cellAt(columnMap, cells, 'expiry')),
    mrpMinor: readMoneyMinor(cellAt(columnMap, cells, 'mrp')),
    costMinor: readMoneyMinor(cellAt(columnMap, cells, 'cost')),
    quantityCanonical,
    supplierName,
    customerName,
    balanceMinor,
  };
}

/**
 * Decide what a row becomes, from what it actually names.
 *
 * A row that names a product is a product row even on a sheet that also carries
 * a supplier column (a stock export names the supplier per line). A row that
 * names only a party is a party row, and one that also carries a balance is a
 * balance row. A row that names neither falls back to the sheet's own shape,
 * which is what its column map already established.
 */
function classify(input: {
  productName: string | null;
  supplierName: string | null;
  customerName: string | null;
  balanceMinor: bigint | null;
  columnMap: ColumnMap;
}): MigrationTargetKey {
  if (input.productName) return MIGRATION_TARGET_KEYS.PRODUCT;
  if (input.supplierName || input.customerName) {
    return input.balanceMinor === null
      ? MIGRATION_TARGET_KEYS.PARTY
      : MIGRATION_TARGET_KEYS.PARTY_BALANCE;
  }
  if (input.columnMap.product !== undefined) return MIGRATION_TARGET_KEYS.PRODUCT;
  if (input.columnMap.balance !== undefined) return MIGRATION_TARGET_KEYS.PARTY_BALANCE;
  return MIGRATION_TARGET_KEYS.PARTY;
}

function deriveNaturalKey(
  target: MigrationTargetKey,
  input: {
    productName: string | null;
    packLabel: string | null;
    barcode: string | null;
    supplierName: string | null;
    customerName: string | null;
  }
): string | null {
  if (target === MIGRATION_TARGET_KEYS.PRODUCT) {
    // A barcode is the incumbent's own globally unique identity; fall back to
    // name plus pack, which is the pair a pharmacist uses to tell two rows apart.
    if (input.barcode) return naturalKey(MIGRATION_TARGET_KEYS.BARCODE, input.barcode);
    if (input.productName) {
      return naturalKey(MIGRATION_TARGET_KEYS.PRODUCT, input.productName, input.packLabel ?? '');
    }
    return null;
  }

  const party = input.supplierName ?? input.customerName;
  return party ? naturalKey(MIGRATION_TARGET_KEYS.PARTY, party) : null;
}

/**
 * The single place a defect becomes an exception row.
 *
 * The batch/expiry/MRP buckets apply only to product rows: a supplier has no
 * expiry, and raising one against a party sheet would bury the real defects.
 */
function deriveExceptions(
  rows: readonly ProfiledRow[],
  table: SourceTable,
  columnMap: ColumnMap,
  context: ProfileContext,
  profiler?: Pick<SourceProfiler, 'duplicateDiscriminator' | 'unrecordedBatchAndExpiry'>
): ProfiledException[] {
  const exceptions: ProfiledException[] = [];
  const quantityUnit =
    context.quantityUnit === 'PACKS' || context.quantityUnit === 'UNITS'
      ? context.quantityUnit
      : null;
  const raise = (rowIndex: number | null, bucket: ExceptionBucket, detail: string) => {
    exceptions.push({ rowIndex, bucket, severity: EXCEPTION_SEVERITY[bucket], detail });
  };

  const seenProductKeys = new Map<string, ProfiledRow>();
  const blankIsNotRecorded = profiler?.unrecordedBatchAndExpiry === 'NOT_RECORDED';
  const asOf = context.asOf ?? new Date();

  rows.forEach((row, index) => {
    const cells = table.rows[index] ?? [];
    const where = `source key ${row.sourceKey}`;

    if (row.targetModelKey === MIGRATION_TARGET_KEYS.PRODUCT) {
      const expiryRaw = rawOf(columnMap, cells, 'expiry');
      if (!row.batchNumber && !blankIsNotRecorded) {
        raise(index, 'MISSING_BATCH', `No batch number for ${where}; it cannot be inferred.`);
      }
      if (
        blankIsNotRecorded &&
        row.expiryDate &&
        // The printed date is the last day the pack may be sold.
        hasKnownExpiryPassed(expiryInstant(row.expiryDate, 'DAY'), asOf)
      ) {
        raise(
          index,
          'EXPIRED_STOCK',
          `Expiry "${expiryRaw}" for ${where} has passed; expired stock cannot be imported.`
        );
      }
      if (!row.expiryDate && !(blankIsNotRecorded && !expiryRaw)) {
        raise(
          index,
          'MISSING_EXPIRY',
          expiryRaw
            ? `Expiry "${expiryRaw}" for ${where} is not a date this profiler reads.`
            : `No expiry for ${where}; it cannot be inferred.`
        );
      }
      if (row.mrpMinor === null) {
        raise(
          index,
          'MISSING_MRP',
          rawOf(columnMap, cells, 'mrp')
            ? `MRP "${rawOf(columnMap, cells, 'mrp')}" for ${where} is not an exact money amount.`
            : `No MRP for ${where}; it cannot be inferred.`
        );
      }

      const packRaw = rawOf(columnMap, cells, 'pack');
      // A strength or volume label is only a problem where packs are converted to units;
      // the quantity check below raises that case.
      if (packRaw && row.packFactor === null && !isMeasuredPackLabel(packRaw)) {
        raise(index, 'UNIT_AMBIGUOUS', `Pack "${packRaw}" for ${where} names no countable unit.`);
      }
      const quantityRaw = rawOf(columnMap, cells, 'quantity');
      // DEV-912: a file with no quantity column (products only) has no count to resolve.
      const quantityMapped = columnMap.quantity !== undefined;
      if ((quantityRaw || (!quantityUnit && quantityMapped)) && row.quantityCanonical === null) {
        raise(
          index,
          'UNIT_AMBIGUOUS',
          !quantityUnit
            ? `Choose whether quantity counts PACKS or UNITS for ${where}.`
            : quantityUnit === 'PACKS' && readQuantity(quantityRaw ?? undefined) !== null
              ? `Quantity "${quantityRaw}" packs for ${where} cannot be converted: no countable pack factor.`
              : `Quantity "${quantityRaw}" for ${where} is not a whole count of a canonical unit.`
        );
      }

      if (row.targetNaturalKey) {
        const discriminator = profiler?.duplicateDiscriminator?.(row);
        const identity =
          discriminator === undefined
            ? row.targetNaturalKey
            : `${row.targetNaturalKey}\u0000${discriminator}`;
        const previous = seenProductKeys.get(identity);
        if (previous) {
          raise(
            index,
            'DUPLICATE_PRODUCT',
            `${where} resolves to the same product as source key ${previous.sourceKey} (${row.targetNaturalKey}).`
          );
        } else {
          seenProductKeys.set(identity, row);
        }
      }
    }

    const partyName = row.supplierName ?? row.customerName;
    if (partyName && context.knownPartyKeys) {
      const key = naturalKey(MIGRATION_TARGET_KEYS.PARTY, partyName);
      if (!context.knownPartyKeys.has(key)) {
        raise(
          index,
          'PARTY_UNMATCHED',
          `Party "${partyName}" for ${where} matches no known party.`
        );
      }
    }

    if (partyName && row.balanceMinor !== null && context.declaredPartyBalanceMinor) {
      const key = naturalKey(MIGRATION_TARGET_KEYS.PARTY, partyName);
      const declared = context.declaredPartyBalanceMinor.get(key);
      if (declared !== undefined && declared !== row.balanceMinor) {
        raise(
          index,
          'BALANCE_MISMATCH',
          `Balance ${row.balanceMinor} for "${partyName}" at ${where} differs from the declared ${declared}.`
        );
      }
    }
  });

  return exceptions;
}

function rawOf(columnMap: ColumnMap, cells: readonly string[], field: SourceField): string | null {
  const raw = cellAt(columnMap, cells, field);
  return isBlank(raw) ? null : raw!.trim();
}
