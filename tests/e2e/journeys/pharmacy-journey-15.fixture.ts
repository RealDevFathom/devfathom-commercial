import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

import { FIXTURE } from '../pharmacy-purchasing-fixture';

export const secondBranch = { code: 'J15-EAST', name: 'Journey 15 East branch' };
export const clerkName = 'Journey 15 Stock Clerk';

/**
 * Run the existing pharmacy-purchasing seed against the same disposable DB
 * first. Give each browser test a fresh order and clerk, so one delivery or
 * login cannot satisfy the other viewport's assertions.
 */
export async function seedJourney() {
  const { organizationId, supplierOrder } = JSON.parse(
    readFileSync('playwright-artifacts/pharmacy-purchasing-fixture/fixture-handle.json', 'utf8')
  ) as { organizationId: string; supplierOrder: { branchId: string; purchaseOrderId: string } };
  const token = randomUUID();
  const branchId = supplierOrder.branchId;
  const clerkId = `j15-clerk-${token}`;
  const email = `j15-${token}@example.test`;
  const orderId = `j15-order-${token}`;
  const orderReference = `PO-${token}`;
  const orderLineId = `j15-line-${token}`;
  const receiptReference = `GRN-${token}`;
  const invoice = `INV-${token}`;
  const batch = `J15-${token}`;
  const expiry = `${new Date().getUTCFullYear() + 2}-06-30`;

  const { secondBranchId, shelfId } = await tenantDatabase(organizationId, async (db) => {
    const other = await db.query<{ id: string }>(
      `INSERT INTO pharmacy_branches (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($1, $2, $3, $4, 'Synthetic test address', $5, 'SD', now())
       ON CONFLICT ("organizationId", code) DO UPDATE SET name = excluded.name
       RETURNING id`,
      [
        `j15-east-${organizationId}`,
        organizationId,
        secondBranch.code,
        secondBranch.name,
        FIXTURE.branch.city,
      ]
    );
    const secondBranchId = other.rows[0]!.id;
    const clerk = await db.query(
      `INSERT INTO users (id, "organizationId", email, name, password, department, title, role, status, "updatedAt")
       SELECT $1, "organizationId", $2, $3, password, department, 'Stock clerk', 'EMPLOYEE', 'ACTIVE', now()
       FROM users WHERE "organizationId" = $4 AND email = $5`,
      [clerkId, email, clerkName, organizationId, FIXTURE.receiver.email]
    );
    if (clerk.rowCount !== 1) throw new Error('The PH-PUR seed user was not found.');
    await db.query(
      `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
       VALUES ($1, $2, $3, 'pharmacy:procurement', 'ALLOW', 'Synthetic goods-in clerk', now())`,
      [`j15-grant-${token}`, organizationId, clerkId]
    );
    for (const id of [branchId, secondBranchId]) {
      await db.query(
        `INSERT INTO pharmacy_branch_assignments (id, "organizationId", "branchId", "userId", "updatedAt")
         VALUES ($1, $2, $3, $4, now())`,
        [randomUUID(), organizationId, id, clerkId]
      );
    }

    const source = await db.query(
      `INSERT INTO pharmacy_purchase_orders
         (id, "organizationId", "branchId", reference, status, "supplierId", "createdByUserId",
          "submittedAt", "approvedAt", "approvedByUserId", "sentAt", "updatedAt")
       SELECT $1, "organizationId", "branchId", $2, 'SENT', "supplierId", "createdByUserId",
              "submittedAt", "approvedAt", "approvedByUserId", "sentAt", now()
       FROM pharmacy_purchase_orders WHERE "organizationId" = $3 AND id = $4`,
      [orderId, orderReference, organizationId, supplierOrder.purchaseOrderId]
    );
    if (source.rowCount !== 1) throw new Error('The PH-PUR seed order was not found.');
    const lines = await db.query(
      `INSERT INTO pharmacy_purchase_order_lines
         (id, "organizationId", "purchaseOrderId", "lineNumber", "medicineId", "packLevelId",
          "orderedPacks", "canonicalUnitsPerPack", "orderedCanonicalUnits", "listPricePerPackMinor")
       SELECT $1, "organizationId", $2, "lineNumber", "medicineId", "packLevelId",
              "orderedPacks", "canonicalUnitsPerPack", "orderedCanonicalUnits", "listPricePerPackMinor"
       FROM pharmacy_purchase_order_lines WHERE "organizationId" = $3 AND "purchaseOrderId" = $4`,
      [orderLineId, orderId, organizationId, supplierOrder.purchaseOrderId]
    );
    if (lines.rowCount !== 1) throw new Error('Expected one PH-PUR seed order line.');
    const locations = await db.query<{ id: string }>(
      `SELECT id FROM pharmacy_stock_locations WHERE "organizationId" = $1 AND "branchId" = $2 AND code = $3`,
      [organizationId, branchId, FIXTURE.shelf.code]
    );
    if (locations.rowCount !== 1) throw new Error('The PH-PUR receiving shelf was not found.');
    return { secondBranchId, shelfId: locations.rows[0]!.id };
  });

  return {
    organizationId,
    branchId,
    secondBranchId,
    shelfId,
    clerkId,
    email,
    orderId,
    orderReference,
    orderLineId,
    receiptReference,
    invoice,
    batch,
    expiry,
  };
}

export type Journey = Awaited<ReturnType<typeof seedJourney>>;

async function tenantDatabase<T>(organizationId: string, run: (db: pg.Client) => Promise<T>) {
  const connectionString = process.env.DATABASE_URL;
  const url = connectionString ? new URL(connectionString) : null;
  if (
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.searchParams.has('host') ||
    url.searchParams.has('hostaddr') ||
    url.searchParams.has('options') ||
    !/(?:^|[-_])(?:e2e|test)(?:[-_]|$)/i.test(url.pathname.slice(1))
  ) {
    throw new Error('Journey 15 requires a disposable database on loopback.');
  }
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    const role = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    if (role.rows[0]?.rolsuper !== false || role.rows[0]?.rolbypassrls !== false) {
      throw new Error('Run Journey 15 as the non-bypass application database role.');
    }
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } finally {
    await db.end();
  }
}

export async function readReceiptState(journey: Journey) {
  return tenantDatabase(journey.organizationId, async (db) => {
    const order = await db.query(`SELECT status FROM pharmacy_purchase_orders WHERE id = $1`, [
      journey.orderId,
    ]);
    const receipts = await db.query<{ id: string; status: string }>(
      `SELECT id, status, "branchId", "purchaseOrderId", "supplierInvoiceRef", "receivedByUserId"
       FROM pharmacy_goods_receipts WHERE "purchaseOrderId" = $1`,
      [journey.orderId]
    );
    const id = receipts.rows[0]?.id ?? null;
    const lines = await db.query(
      `SELECT "purchaseOrderLineId", "batchNumber", "printedExpiry"::date::text, "expiryPrecision",
              "invoicedPricePerPackMinor", "unitCostMinor", "printedMrpMinor", "receivedPacks",
              "receivedCanonicalUnits", "acceptedCanonicalUnits", "rejectedCanonicalUnits"
       FROM pharmacy_goods_receipt_lines WHERE "goodsReceiptId" = $1`,
      [id]
    );
    // Search by our invoice across both branches, not through the receipt's
    // stock pointer: an extra movement into the sibling branch must fail.
    // Lots suffix the source invoice with a line number when they are posted.
    const stock = await db.query(
      `SELECT lot."branchId", batch."batchNumber", lot."receivedExpiresAt"::date::text,
              lot."receivedExpiryPrecision", lot."unitCostMinor", balance."stockLocationId",
              balance.disposition, balance."onHandUnits", balance."sealedPacks", balance."looseUnits"
       FROM pharmacy_inventory_lots lot
       JOIN pharmacy_manufacturing_batches batch ON batch.id = lot."manufacturingBatchId"
       LEFT JOIN pharmacy_stock_balances balance ON balance."inventoryLotId" = lot.id
       WHERE lot."supplierInvoiceRef" = $1 OR starts_with(lot."supplierInvoiceRef", $1 || '#')`,
      [journey.invoice]
    );
    const movements = await db.query(
      `SELECT move."branchId", move."stockLocationId", move.kind, move.disposition,
              move."quantityUnits", move."actorId"
       FROM pharmacy_stock_movements move
       JOIN pharmacy_inventory_lots lot ON lot.id = move."inventoryLotId"
       WHERE lot."supplierInvoiceRef" = $1 OR starts_with(lot."supplierInvoiceRef", $1 || '#')`,
      [journey.invoice]
    );
    const journal = await db.query(
      `SELECT entry.id AS "entryId", line."accountCode", line.side, line."amountMinor",
              line."branchId", entry.currency, entry."actorId"
       FROM finance_journal_entries entry
       LEFT JOIN finance_journal_lines line ON line."entryId" = entry.id
       WHERE entry."sourceKind" = 'PHARMACY_GOODS_RECEIPT' AND entry."sourceId" = $1
       ORDER BY line.side`,
      [id]
    );
    const exceptions = await db.query(
      `SELECT "branchId", kind, status, "expectedUnits", "observedUnits", "expectedMinor", "observedMinor"
       FROM pharmacy_receiving_exceptions WHERE "goodsReceiptId" = $1`,
      [id]
    );
    return {
      order: order.rows,
      receipts: receipts.rows,
      lines: lines.rows,
      stock: stock.rows,
      movements: movements.rows,
      journal: journal.rows,
      exceptions: exceptions.rows,
    };
  });
}

export async function readPostAudit(journey: Journey, receiptId: string) {
  return tenantDatabase(journey.organizationId, async (db) => {
    const result = await db.query(
      `SELECT "actorId", "actorName", "actorType", "actorRole", source, action, outcome,
              metadata->>'branchId' AS "branchId"
       FROM audit_logs
       WHERE "actorId" = $1 AND action = 'postGoodsReceipt'
         AND input->>'goodsReceiptId' = $2`,
      [journey.clerkId, receiptId]
    );
    return result.rows;
  });
}

export async function readReceiptExceptions(journey: Journey) {
  return tenantDatabase(journey.organizationId, async (db) => {
    const { rows } = await db.query<{
      id: string;
      kind: string;
      status: string;
      resolutionNote: string | null;
      resolvedByUserId: string | null;
    }>(
      `SELECT exception.id, exception.kind, exception.status,
              exception."resolutionNote", exception."resolvedByUserId"
       FROM pharmacy_receiving_exceptions exception
       JOIN pharmacy_goods_receipts receipt ON receipt.id = exception."goodsReceiptId"
       WHERE receipt."purchaseOrderId" = $1 AND exception."branchId" = $2
       ORDER BY exception."raisedAt", exception.id`,
      [journey.orderId, journey.branchId]
    );
    return rows;
  });
}
