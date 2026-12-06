/**
 * T3d — READ-ONLY audit of pharmacy pack-size and zero-price mismatches.
 *
 *   bun scripts/pharmacy-pack-size-audit.ts <organizationId> [--json]
 *
 * Section 1 lists packs and lots where the pack size the counter would use
 * (counter-pricing `salePackUnits`) differs from the size receiving resolves
 * (pack-conversion `packConversions`), or where a lot's frozen unitsPerPack
 * differs from today's resolved size. Section 2 lists printed-MRP rules and pack
 * prices whose per-unit price rounds to zero (a sale unit that would be free).
 *
 * It only SELECTs: the transaction is opened READ ONLY and always rolled back.
 * Nothing is corrected automatically.
 *
 * WHICH ORGANISATION IS READ: the <organizationId> argument alone decides it.
 * Row-level security will NOT stop a wrong id: the script sets
 * app.current_organization_id to whatever you type, so a mistyped or another
 * tenant's id simply reads that tenant. Check the id before you run it.
 *
 * BRANCH COVERAGE: app.current_branch_id is set to empty. The lot and stock
 * balance policies (tenant_branch_isolation) only narrow to a branch when that
 * setting is non-empty, so an empty setting returns every branch of the
 * organisation. The report header states how many lots and branches were read.
 *
 * Environment: AUDIT_DATABASE_URL (or DATABASE_URL), a restricted runtime role.
 * Failures print a fixed message and the error class name only, never the URL.
 * Not part of CI.
 */
import { pathToFileURL } from 'node:url';

import pg from 'pg';

import {
  auditFailureMessage,
  findPackSizeMismatches,
  findZeroPriceRows,
  type AuditLot,
  type AuditPackLevel,
  type AuditPriceRow,
  type PackSizeFinding,
  type ZeroPriceFinding,
} from '../src/lib/pharmacy/pack-size-audit';

export type AuditClient = {
  query: <R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ) => Promise<{ rows: R[] }>;
};

export type PackSizeAuditReport = {
  organizationId: string;
  generatedAt: string;
  /** What the audit actually read, so a partial read is never silent. */
  coverage: { lots: number; branches: string[] };
  packSizeMismatches: (PackSizeFinding & { medicine: string })[];
  zeroPrices: (ZeroPriceFinding & { medicine: string })[];
};

export function parseArgs(argv: readonly string[]) {
  let organizationId: string | null = null;
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown argument: ${arg}`);
    else if (organizationId === null) organizationId = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!organizationId)
    throw new Error('Usage: pharmacy-pack-size-audit.ts <organizationId> [--json]');
  return { organizationId, json };
}

/** Collect the report inside a transaction the caller opened READ ONLY. */
export async function collectAudit(
  client: AuditClient,
  organizationId: string,
  at: Date
): Promise<PackSizeAuditReport> {
  const q = <R extends Record<string, unknown>>(sql: string) =>
    client.query<R>(sql, [organizationId]);

  const levelRows = await q<
    Omit<AuditPackLevel, 'effectiveFrom' | 'effectiveTo'> & {
      effectiveFrom: Date;
      effectiveTo: Date | null;
      medicine: string;
    }
  >(`SELECT pl."id", pl."presentationId", pl."versionGroupId", pl."level", pl."unitsPerParent",
            pl."parentPackLevelId", pl."effectiveFrom", pl."effectiveTo", m."productName" AS medicine
       FROM "pharmacy_pack_levels" pl
       JOIN "pharmacy_presentations" p ON p."organizationId" = pl."organizationId" AND p."id" = pl."presentationId"
       JOIN "pharmacy_medicines" m ON m."organizationId" = p."organizationId" AND m."id" = p."medicineId"
      WHERE pl."organizationId" = $1
      ORDER BY m."productName", pl."id"`);
  const levels: AuditPackLevel[] = levelRows.rows;
  const medicineOf = new Map(levelRows.rows.map((row) => [row.id, row.medicine]));

  const lotRows = await q<AuditLot>(
    `SELECT l."id" AS "lotId", l."branchId", l."packLevelId", b."batchNumber", l."unitsPerPack",
            COALESCE(SUM(s."onHandUnits"), 0)::int AS "onHandUnits"
       FROM "pharmacy_inventory_lots" l
       JOIN "pharmacy_manufacturing_batches" b ON b."organizationId" = l."organizationId" AND b."id" = l."manufacturingBatchId"
       LEFT JOIN "pharmacy_stock_balances" s ON s."organizationId" = l."organizationId" AND s."inventoryLotId" = l."id"
      WHERE l."organizationId" = $1
      GROUP BY l."id", b."batchNumber"
      ORDER BY l."id"`
  );

  const rules = await q<{
    id: string;
    packLevelId: string;
    batchReference: string;
    printedMrpMinor: number;
    roundingIncrementMinor: number;
  }>(
    `SELECT "id","packLevelId","batchReference","printedMrpMinor","roundingIncrementMinor"
       FROM "pharmacy_medicine_pack_mrps" WHERE "organizationId" = $1 ORDER BY "id"`
  );
  // Only the price in force: the latest row per pack level, branch and override flag.
  const packPrices = await client.query<{
    id: string;
    packLevelId: string;
    branchId: string | null;
    mrpMinor: number;
    sellingPriceMinor: number | null;
  }>(
    `SELECT DISTINCT ON ("packLevelId","branchId","isOverride")
            "id","packLevelId","branchId","mrpMinor","sellingPriceMinor"
       FROM "pharmacy_pack_prices"
      WHERE "organizationId" = $1 AND "effectiveFrom" <= $2
      ORDER BY "packLevelId","branchId","isOverride","effectiveFrom" DESC,"id" DESC`,
    [organizationId, at]
  );

  const prices: AuditPriceRow[] = [
    ...rules.rows.map((r) => ({
      source: 'PRINTED_MRP_RULE' as const,
      id: r.id,
      packLevelId: r.packLevelId,
      scope: r.batchReference,
      field: 'printedMrpMinor' as const,
      packPriceMinor: r.printedMrpMinor,
      roundingIncrementMinor: r.roundingIncrementMinor,
    })),
    ...packPrices.rows.flatMap((r): AuditPriceRow[] => {
      const base = {
        source: 'PACK_PRICE' as const,
        id: r.id,
        packLevelId: r.packLevelId,
        scope: r.branchId,
        roundingIncrementMinor: 1,
      };
      return [
        { ...base, field: 'mrpMinor', packPriceMinor: r.mrpMinor },
        ...(r.sellingPriceMinor === null
          ? []
          : [
              { ...base, field: 'sellingPriceMinor' as const, packPriceMinor: r.sellingPriceMinor },
            ]),
      ];
    }),
  ];

  const name = (id: string) => medicineOf.get(id) ?? '(unknown)';
  return {
    organizationId,
    generatedAt: at.toISOString(),
    coverage: {
      lots: lotRows.rows.length,
      branches: [...new Set(lotRows.rows.map((l) => l.branchId))].sort(),
    },
    packSizeMismatches: findPackSizeMismatches({ levels, lots: lotRows.rows, at }).map((f) => ({
      ...f,
      medicine: name(f.packLevelId),
    })),
    zeroPrices: findZeroPriceRows({ levels, prices, at }).map((f) => ({
      ...f,
      medicine: name(f.packLevelId),
    })),
  };
}

const cell = (value: unknown) => (value === null || value === undefined ? '-' : String(value));

function table(headers: string[], rows: unknown[][]): string {
  if (rows.length === 0) return '(none)';
  const all = [headers, ...rows.map((row) => row.map(cell))];
  const widths = headers.map((_, i) => Math.max(...all.map((row) => row[i]!.length)));
  return all
    .map((row) =>
      row
        .map((c, i) => c.padEnd(widths[i]!))
        .join('  ')
        .trimEnd()
    )
    .join('\n');
}

export function formatReport(report: PackSizeAuditReport): string {
  return [
    `Pack-size audit for organisation ${report.organizationId} at ${report.generatedAt} (read only)`,
    'The organisation id argument alone decides which organisation is read; row-level security will not stop a wrong id.',
    `Coverage: ${report.coverage.lots} lot(s) across ${report.coverage.branches.length} branch(es)` +
      ` [${report.coverage.branches.join(', ')}]; the branch setting is empty, so no branch is excluded.`,
    '',
    `1. Pack-size mismatches (${report.packSizeMismatches.length})`,
    table(
      [
        'medicine',
        'pack',
        'lot',
        'branch',
        'batch',
        'counter',
        'receiving',
        'lot size',
        'on hand',
        'why',
      ],
      report.packSizeMismatches.map((f) => [
        f.medicine,
        `${f.level} ${f.packLevelId}`,
        f.lotId,
        f.branchId,
        f.batchNumber,
        f.counterUnits,
        f.receivingUnits,
        f.lotUnitsPerPack,
        f.onHandUnits,
        f.reasons.join('+'),
      ])
    ),
    '',
    `2. Zero-price sale units (${report.zeroPrices.length})`,
    table(
      [
        'medicine',
        'source',
        'row',
        'pack',
        'scope',
        'field',
        'pack price (paisa)',
        'increment',
        'free units',
      ],
      report.zeroPrices.map((f) => [
        f.medicine,
        f.source,
        f.id,
        f.packLevelId,
        f.scope,
        f.field,
        f.packPriceMinor,
        f.roundingIncrementMinor,
        f.zeroUnits.join('; '),
      ])
    ),
  ].join('\n');
}

/**
 * Open one READ ONLY transaction as the audit does, collect, and roll back.
 * Exported so a database test can run exactly what the script runs.
 */
export async function runAudit(
  connectionString: string,
  organizationId: string,
  at: Date
): Promise<PackSizeAuditReport> {
  const client = new pg.Client({ connectionString });
  // A dropped connection emits 'error'; the pending query rejects, so swallow it here.
  client.on('error', () => undefined);
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    try {
      await client.query(
        `SELECT set_config('app.is_platform_admin','false',true),
                set_config('app.current_organization_id',$1,true),
                set_config('app.current_branch_id','',true)`,
        [organizationId]
      );
      return await collectAudit(client as unknown as AuditClient, organizationId, at);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function main() {
  const { organizationId, json } = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.AUDIT_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('missing database url');
  const report = await runAudit(databaseUrl, organizationId, new Date());
  console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Fixed sentence + class name only: error messages can echo the connection string.
    console.error(auditFailureMessage(error));
    process.exitCode = 1;
  });
}
