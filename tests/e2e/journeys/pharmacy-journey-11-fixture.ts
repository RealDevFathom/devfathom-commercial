import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const { organizationId, branchId, adminId, patientId, prescriptionId } = PHARMACY_E2E;
const rx = PHARMACY_E2E.medicines.rx;
const secondBranchId = 'branch_journey_11_e2e_unassigned';

function localDatabaseUrl() {
  if (process.env.PHARMACY_E2E !== '1' || process.env.STAGING_DEMO_SEED === '1')
    throw new Error('Journey 11 requires the disposable pharmacy E2E lane.');
  const url = new URL(resolvePharmacyE2eDatabaseUrl());
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
    throw new Error('Journey 11 requires a loopback database.');
  return url.href;
}

async function inSeededPharmacy<T>(run: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: localDatabaseUrl() });
  await db.connect();
  try {
    await db.query('BEGIN');
    const result = await db.query<{ allowed: boolean }>(
      'SELECT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AS allowed FROM pg_roles WHERE rolname=current_user'
    );
    if (!result.rows[0]?.allowed) throw new Error('Journey 11 requires a runtime RLS role.');
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
    const value = await run(db);
    await db.query('COMMIT');
    return value;
  } finally {
    await db.end();
  }
}

export async function stageSubstitutionBills() {
  const key = `journey11_${randomUUID()}`;
  const labelKey = key.slice(10, 18);
  const alternative = { id: `${key}_supplied`, label: `Capsule alternate E2E ${labelKey}` };
  const bills = [
    { suffix: 'first', branchId, prescribed: `Capsule first bill E2E ${labelKey}` },
    { suffix: 'second', branchId, prescribed: `Capsule second bill E2E ${labelKey}` },
    {
      suffix: 'other_branch',
      branchId: secondBranchId,
      prescribed: `Capsule other branch E2E ${labelKey}`,
    },
  ].map((bill, index) => {
    const id = `${key}_${bill.suffix}`;
    return {
      ...bill,
      id,
      receiptNumber: bill.suffix === 'second' ? (Number.parseInt(labelKey, 16) % 999_999_999) + 1 : null,
      saleLineId: `${id}_sale_line`,
      prescriptionLineId: `${id}_rx_line`,
      prescribedId: `${id}_presentation`,
      quantity: index + 1,
      // The seeded synthetic price is 40,000 minor units for 80 capsules.
      unitPriceMinor: rx.printedMrpMinor / rx.unitsPerPack,
    };
  });
  const suppliedPackId = `${key}_supplied_unit`;
  return inSeededPharmacy(async (db) => {
    // The stock and pharmacist come from the existing counter seed. Add only review-ready,
    // open, untendered bills so this journey starts at the clinical hand-off, not setup.
    // Serialize line-number allocation across the desktop and mobile workers.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [prescriptionId]);
    await db.query(
      `INSERT INTO pharmacy_branches
       (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($1, $2, 'J11-OTHER', 'Journey 11 synthetic branch', '1 Fixture Road', 'Lahore', 'PB', now())
       ON CONFLICT (id) DO NOTHING`,
      [secondBranchId, organizationId]
    );
    const addPresentation = (id: string, label: string) =>
      db.query(
        `INSERT INTO pharmacy_presentations
         (id, "medicineId", "dosageForm", route, presentation, "updatedAt")
         VALUES ($1, $2, 'Capsule', 'Oral', $3, now())`,
        [id, rx.id, label]
      );
    await addPresentation(alternative.id, alternative.label);
    await db.query(
      `INSERT INTO pharmacy_pack_levels
       (id, "presentationId", "versionGroupId", version, level, "unitsPerParent", "effectiveFrom")
       VALUES ($1, $2, $1, 1, 'UNIT', 1, now())`,
      [suppliedPackId, alternative.id]
    );
    for (const bill of bills) {
      await addPresentation(bill.prescribedId, bill.prescribed);
      await db.query(
        `INSERT INTO pharmacy_prescription_lines
         (id, "prescriptionId", "lineNumber", "medicineId", "presentationId", "authorizedCanonicalUnits", directions)
         VALUES ($1, $2, (SELECT max("lineNumber")+1 FROM pharmacy_prescription_lines
                          WHERE "organizationId"=$3 AND "prescriptionId"=$2), $4, $5, 10, 'Synthetic fixture')`,
        [bill.prescriptionLineId, prescriptionId, organizationId, rx.id, bill.prescribedId]
      );
      await db.query(
        `INSERT INTO pharmacy_sales (id, "branchId", "createdByUserId", "receiptNumber", "updatedAt")
         VALUES ($1, $2, $3, $4, now())`,
        [bill.id, bill.branchId, adminId, bill.receiptNumber]
      );
      await db.query(
        `INSERT INTO pharmacy_sale_lines
         (id, "branchId", "saleId", "medicineId", "presentationId", "packLevelId", "saleUnit",
          quantity, "canonicalUnitsPerSaleUnit", "canonicalUnits", "unitPriceMinor", "grossMinor",
          "proRataCeilingMinor", "unitCostMinor", "prescriptionLineId", "prescriptionPatientId", "idempotencyKey")
         VALUES ($1, $2, $3, $4, $5, $6, 'UNIT', $7, 1, $7, $8, $7::int * $8::int, $8, 250, $9, $10, $1)`,
        [
          bill.saleLineId,
          bill.branchId,
          bill.id,
          rx.id,
          bill.suffix === 'first' ? alternative.id : rx.presentationId,
          bill.suffix === 'first' ? suppliedPackId : rx.packLevelIds.unit,
          bill.quantity,
          bill.unitPriceMinor,
          bill.prescriptionLineId,
          patientId,
        ]
      );
      await db.query(
        `INSERT INTO pharmacy_pharmacist_review_items (id, "prescriptionLineId", "saleLineId", "requestedByUserId")
         VALUES ($1, $2, $3, $4)`,
        [`${bill.id}_review`, bill.prescriptionLineId, bill.saleLineId, adminId]
      );
    }
    return { alternative, bills };
  });
}

type StagedBills = Awaited<ReturnType<typeof stageSubstitutionBills>>;

export function readSubstitutionEffects({ bills }: StagedBills) {
  return inSeededPharmacy(async (db) => {
    const saleIds = bills.map((bill) => bill.id);
    const saleLineIds = bills.map((bill) => bill.saleLineId);
    const stock = await db.query(
      `SELECT balance."branchId", balance."inventoryLotId", balance."stockLocationId", balance.disposition,
              balance."onHandUnits", balance."sealedPacks", balance."looseUnits"
       FROM pharmacy_stock_balances balance
       JOIN pharmacy_inventory_lots lot ON lot."organizationId"=balance."organizationId"
                                        AND lot.id=balance."inventoryLotId"
       WHERE balance."organizationId"=$1 AND lot."manufacturingBatchId"=$2
         AND balance."branchId"=ANY($3)
       ORDER BY 1, 2, 3, 4`,
      [organizationId, rx.batchId, [branchId, secondBranchId]]
    );
    const movements = await db.query(
      `SELECT count(*)::int AS count FROM pharmacy_stock_movements
       WHERE "organizationId"=$1 AND "branchId"=ANY($2)`,
      [organizationId, [branchId, secondBranchId]]
    );
    const money = await db.query(
      `SELECT sale.id, sale."branchId", sale.status, sale."receiptNumber",
         (SELECT sum(line."grossMinor"-line."discountMinor")::int
            FROM pharmacy_sale_lines line WHERE line."saleId"=sale.id
              AND line."organizationId"=sale."organizationId") AS "billMinor",
         (SELECT count(*)::int FROM pharmacy_tenders tender WHERE tender."saleId"=sale.id
              AND tender."organizationId"=sale."organizationId") AS tenders,
         (SELECT coalesce(sum(tender."amountMinor"),0)::int FROM pharmacy_tenders tender
            WHERE tender."saleId"=sale.id AND tender."organizationId"=sale."organizationId") AS "paidMinor"
       FROM pharmacy_sales sale WHERE sale."organizationId"=$1 AND sale.id=ANY($2) ORDER BY array_position($2::text[], sale.id)`,
      [organizationId, saleIds]
    );
    const evidence = await db.query(
      `SELECT "saleLineId", "prescriptionLineId", "prescribedPresentationId", "suppliedPresentationId",
              "equivalenceBasis", "patientCommunication", "jurisdictionRuleRef", "actorUserId"
       FROM pharmacy_substitution_records WHERE "organizationId"=$1 AND "saleLineId"=ANY($2)`,
      [organizationId, saleLineIds]
    );
    const audit = await db.query(
      `SELECT action, source, outcome, "actorId", metadata->>'branchId' AS "branchId",
              input->>'saleLineId' AS "saleLineId", input->>'prescriptionLineId' AS "prescriptionLineId"
       FROM audit_logs WHERE "organizationId"=$1 AND action='pharmacyDispensing.recordSubstitution'
         AND (input->>'saleLineId')=ANY($2)`,
      [organizationId, saleLineIds]
    );
    return {
      stock: stock.rows,
      movementCount: movements.rows[0]!.count,
      money: money.rows,
      evidence: evidence.rows,
      audit: audit.rows,
    };
  });
}
