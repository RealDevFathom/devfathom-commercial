import { Prisma } from '@/generated/prisma/client';
import { inventoryAccounts, inventoryChange } from './finance-reports';
import type { ChartId } from './visual-chart';
import { reportSaleLineJoin } from './trading-report-sql';

const sql = Prisma.sql;
const org = sql`current_setting('app.current_organization_id',true)`;

export function cashFacts(chart: ChartId) {
  const cashier = sql`COALESCE(u.name,'Unknown cashier')`;
  const shift = sql`concat(c."businessDate",' · ',br.name,' · ', c."deviceId",' #',c.sequence,' · ',${cashier})`;
  const key =
    chart === 'cashDay'
      ? sql`c."businessDate"::text`
      : chart === 'cashShift'
        ? sql`c.id`
        : sql`c."cashierId"`;
  const label = chart === 'cashDay' ? key : chart === 'cashShift' ? shift : cashier;
  return sql`SELECT ${key} AS key,${label} AS label,c.id AS ref,${shift} AS detail,
    c."varianceMinor"::bigint AS amount,0::bigint AS base,0 AS excluded
    FROM bounds b JOIN pharmacy_cash_shifts c ON c."organizationId"=${org} AND c."branchId"=b.id
    AND c.status='CLOSED' AND c."varianceMinor" IS NOT NULL
    AND c."businessDate">=b.first AND c."businessDate"<b.stop
    JOIN pharmacy_branches br ON br."organizationId"=c."organizationId" AND br.id=c."branchId"
    LEFT JOIN users u ON u."organizationId"=c."organizationId" AND u.id=c."cashierId"`;
}

export function purchaseFacts(chart: ChartId) {
  if (chart === 'supplierReturn')
    return sql`SELECT r."supplierId" AS key, s.name AS label,l.id AS ref,
    concat(r.reference,' · ',l.reason) AS detail,l."expectedCreditMinor"::bigint AS amount,0::bigint AS base,0 AS excluded
    FROM bounds b JOIN pharmacy_purchase_returns r ON r."organizationId"=${org} AND r."branchId"=b.id
    AND r."dispatchedAt">=b.start_at AND r."dispatchedAt"<b.stop_at
    JOIN pharmacy_purchase_return_lines l ON l."organizationId"=r."organizationId"
    AND l."branchId"=r."branchId" AND l."purchaseReturnId"=r.id
    JOIN pharmacy_suppliers s ON s."organizationId"=r."organizationId" AND s.id=r."supplierId"`;
  const daily = chart === 'purchaseDay';
  // One accrual leg per receipt. Include signed reversing entries on their own posting day.
  return sql`SELECT ${daily ? sql`d.day` : sql`r."supplierId"`} AS key, ${daily ? sql`d.day` : sql`s.name`} AS label,
    line.id AS ref,concat(s.name,' · ',r.reference) AS detail,
    -(${inventoryChange}) AS amount,0::bigint AS base,0 AS excluded,e.currency::text AS currency
    FROM bounds b JOIN finance_journal_entries e ON e."organizationId"=${org} AND e."branchId"=b.id
      AND e."occurredAt">=b.start_at AND e."occurredAt"<b.stop_at
    ${daily ? sql`JOIN days d ON d.id=b.id AND e."occurredAt">=d.start_at AND e."occurredAt"<d.stop_at` : Prisma.empty}
    JOIN finance_journal_lines line ON line."organizationId"=e."organizationId" AND line."entryId"=e.id
      AND line."branchId"=b.id AND line."accountCode"='GOODS_RECEIVED_ACCRUAL'
    JOIN pharmacy_goods_receipts r ON r."organizationId"=e."organizationId" AND r."branchId"=b.id AND r.id=e."sourceId"
    JOIN pharmacy_suppliers s ON s."organizationId"=r."organizationId" AND s.id=r."supplierId"
    WHERE e."sourceKind"='PHARMACY_GOODS_RECEIPT'`;
}

// The command centre's expiry windows are cumulative, based on current sellable balances.
export function stockActivityFacts(chart: ChartId, branchSuffix: Prisma.Sql) {
  if (chart === 'stockExpiry')
    return sql`SELECT days::text AS key,concat('Within ',days,' days') AS label,
  concat(bal."inventoryLotId",'/',bal."stockLocationId") AS ref,concat(m."productName",' · ',b."batchNumber"${branchSuffix}) AS detail,
  bal."onHandUnits"::bigint*lot."unitCostMinor" AS amount,0::bigint AS base,0 AS excluded
  FROM bounds w JOIN pharmacy_stock_balances bal ON bal."organizationId"=${org} AND bal."branchId"=w.id
  JOIN pharmacy_inventory_lots lot ON lot."organizationId"=bal."organizationId" AND lot."branchId"=bal."branchId" AND lot.id=bal."inventoryLotId"
  JOIN pharmacy_manufacturing_batches b ON b."organizationId"=lot."organizationId" AND b.id=lot."manufacturingBatchId"
  JOIN pharmacy_medicines m ON m."organizationId"=b."organizationId" AND m.id=b."medicineId"
  CROSS JOIN (VALUES(30),(60),(90)) window_size(days)
  WHERE bal."disposition"='AVAILABLE' AND b.state='ACTIVE' AND bal."onHandUnits">0
  AND b."expiresAt" > date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
  AND b."expiresAt" < date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + days * interval '1 day'`;
  if (chart === 'stockout') {
    // A zero-unit opening import still creates a received lot. Require an unreversed
    // addition to available stock at this branch, even if it predates the report range.
    const asOf = sql`date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
    return sql`SELECT s."medicineId" AS key,m."productName" AS label,s.id AS ref,concat(s.explanation${branchSuffix}) AS detail,
  s."neededUnits"::bigint AS amount,0::bigint AS base,0 AS excluded
  FROM bounds b JOIN pharmacy_stock_signals s ON s."organizationId"=${org} AND s."branchId"=b.id
  JOIN pharmacy_medicines m ON m."organizationId"=s."organizationId" AND m.id=s."medicineId"
  WHERE s.kind='STOCKOUT' AND s.status IN ('OPEN','ACKNOWLEDGED','SNOOZED')
   AND s."computedAt"+s."freshnessSeconds"*interval '1 second' >= ${asOf}
   AND EXISTS (
     SELECT 1 FROM pharmacy_manufacturing_batches batch
     JOIN pharmacy_inventory_lots lot ON lot."organizationId"=batch."organizationId"
       AND lot."manufacturingBatchId"=batch.id
     JOIN pharmacy_stock_movements mv ON mv."organizationId"=lot."organizationId"
       AND mv."branchId"=lot."branchId" AND mv."inventoryLotId"=lot.id
     WHERE batch."organizationId"=s."organizationId" AND batch."medicineId"=s."medicineId"
       AND lot."branchId"=s."branchId" AND lot."receivedAt"<=${asOf} AND mv."occurredAt"<=${asOf}
       AND mv.disposition='AVAILABLE' AND mv."quantityUnits">0 AND mv."reversesMovementId" IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM pharmacy_stock_movements rev
         WHERE rev."organizationId"=mv."organizationId" AND rev."branchId"=mv."branchId"
           AND rev."reversesMovementId"=mv.id AND rev."occurredAt"<=${asOf}
       )
   )`;
  }
  return sql`SELECT l."medicineId" AS key,m."productName" AS label,l.id AS ref,
  concat(s."businessDate",' · ',m."productName"${branchSuffix}) AS detail,
  l."canonicalUnits"::bigint AS amount,0::bigint AS base,0 AS excluded
  FROM bounds b JOIN pharmacy_sales s ON s."organizationId"=${org} AND s."branchId"=b.id AND s.status='COMPLETED'
  AND s."businessDate">=b.first AND s."businessDate"<b.stop
  JOIN pharmacy_sale_lines l ON ${reportSaleLineJoin}
  JOIN pharmacy_medicines m ON m."organizationId"=l."organizationId" AND m.id=l."medicineId"`;
}

export const STOCK_LINE_LIMIT = 100000;
export function stockValueFacts(chart: ChartId, now: Date) {
  // Same signed accounts and line-level branch attribution as perpetualValuation,
  // including transfer destinations, opening entries and unallocated postings.
  const postings = sql`SELECT line.id AS ref,b.id AS branch,e."occurredAt" AS at,
    ${inventoryChange} AS amount,e.currency::text AS currency,
    line."productId" AS product,line."lotId" AS lot,b.start_at
    FROM bounds b JOIN finance_journal_lines line ON line."organizationId"=${org}
     AND line."branchId"=b.id AND ${inventoryAccounts}
    JOIN finance_journal_entries e ON e."organizationId"=line."organizationId" AND e.id=line."entryId"
     AND e."occurredAt"<b.stop_at AND e."occurredAt"<=${now}
    LIMIT ${STOCK_LINE_LIMIT + 1}`;
  const category = sql`COALESCE(nullif(trim(m."retailCategory"),''),initcap(replace(m."productFamily"::text,'_',' ')),'Unassigned')`;
  const detail =
    chart === 'stockCategory'
      ? sql`
    SELECT ${category} AS key,${category} AS label,p.ref, COALESCE(m."productName",'Unassigned') AS detail,
      amount,0::bigint AS base,0 AS excluded,currency
    FROM postings p LEFT JOIN pharmacy_inventory_lots l ON l."organizationId"=${org} AND l.id=p.lot
    LEFT JOIN pharmacy_manufacturing_batches batch ON batch."organizationId"=l."organizationId" AND batch.id=l."manufacturingBatchId"
    LEFT JOIN pharmacy_medicines m ON m."organizationId"=${org} AND m.id=COALESCE(batch."medicineId",p.product)`
      : sql`SELECT day AS key, day AS label, id AS ref, name AS detail,
      SUM(delta) OVER (PARTITION BY id,currency ORDER BY day)::bigint AS amount,0::bigint AS base,0 AS excluded,currency
    FROM (
      SELECT d.id,d.day,br.name,c.currency,COALESCE(SUM(p.amount),0) AS delta
      FROM days d JOIN pharmacy_branches br ON br."organizationId"=${org} AND br.id=d.id
      JOIN (SELECT DISTINCT branch,currency FROM postings) c ON c.branch=d.id
      LEFT JOIN postings p ON p.branch=d.id AND p.currency=c.currency
       AND (p.at>=d.start_at OR d.start_at=p.start_at) AND p.at<d.stop_at
      WHERE d.start_at<=${now}
      GROUP BY d.id,d.day,br.name,c.currency
    ) daily`;
  return sql`WITH postings AS MATERIALIZED (${postings}) SELECT v.*,(SELECT COUNT(*) FROM postings) AS size FROM (${detail}) v`;
}
