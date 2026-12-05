import { hashSync } from 'bcryptjs';
import { Pool, type PoolClient } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_ROLE_TEMPLATES } from '../../../src/lib/vertical-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const {
  organizationId,
  medicines: { otc },
} = PHARMACY_E2E;
const main = {
  id: PHARMACY_E2E.branchId,
  name: PHARMACY_E2E.branchName,
  locationId: PHARMACY_E2E.stockLocationId,
};
const annex = {
  id: 'branch_pharmacy_journey_14_annex',
  name: 'Synthetic Annex E2E',
  locationId: 'store_pharmacy_journey_14_annex',
};
const annexLot = 'lot_pharmacy_journey_14_annex';
const roleId = 'role_pharmacy_journey_14_manager_counter';
const jurisdictionId = 'jurisdiction_pharmacy_journey_14';
export const journeyBranches = { desktop: main, mobile: annex };

type Branch = { id: string; name: string; locationId: string };
type Close = { id: string; createdAt: Date };
type Reopen = { id: string; closeId: string; createdAt: Date };

function isLoopback(url: URL) {
  return ['127.0.0.1', 'localhost'].includes(url.hostname);
}

export function localJourneyOrigin(baseURL: string | undefined) {
  if (!baseURL) throw new Error('Journey 14 requires the isolated app on a loopback HTTP origin.');
  const url = new URL(baseURL);
  if (url.protocol !== 'http:' || !isLoopback(url)) {
    throw new Error('Journey 14 requires the isolated app on a loopback HTTP origin.');
  }
  return url.origin;
}

export function journeyDatabase() {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('Journey 14 is local only.');
  const database = new URL(resolvePharmacyE2eDatabaseUrl());
  if (!isLoopback(database)) {
    throw new Error('Journey 14 requires an isolated loopback Postgres database.');
  }
  const pool = new Pool({ connectionString: database.href });

  async function scoped<T>(run: (db: PoolClient) => Promise<T>, platform = false) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query(
        `SELECT set_config('app.is_platform_admin', $1, true),
                set_config('app.current_organization_id', $2, true)`,
        [String(platform), organizationId]
      );
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  return {
    async seed(site: Branch) {
      const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
      if (!password)
        throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required for the synthetic login.');
      const suffix = site.id === main.id ? 'main' : 'annex';
      const manager = {
        id: `manager_journey_14_${suffix}`,
        name: `Journey 14 Manager (${site.name})`,
        email: `journey-14-${suffix}@pharmacy-counter-e2e.devfathom.invalid`,
        pin: suffix === 'main' ? '583917' : '734681',
        password,
      };
      const staffId = `staff_${manager.id}`;

      await scoped(async (db) => {
        const roles = await db.query<{ restricted: boolean }>(`
          SELECT NOT r.rolsuper AND NOT r.rolbypassrls AND NOT EXISTS (
            SELECT 1 FROM pg_roles elevated
            WHERE (elevated.rolsuper OR elevated.rolbypassrls)
              AND pg_has_role(current_user, elevated.oid, 'member')
          ) AS restricted FROM pg_roles r WHERE r.rolname = current_user`);
        if (roles.rows[0]?.restricted !== true)
          throw new Error('Use the RLS-bound E2E runtime role.');

        // The real manager template runs day close. Delegate counter work as well, but
        // do not grant all-branch day close or use the organization administrator.
        const template = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'manager');
        if (!template) throw new Error('Missing pharmacy Manager role template.');
        await db.query(
          `INSERT INTO organization_roles (id,"organizationId",key,name,"updatedAt")
           VALUES ($1,$2,'journey-14-manager-counter','Manager (Counter)',now())
           ON CONFLICT (id) DO NOTHING`,
          [roleId, organizationId]
        );
        await db.query(
          `INSERT INTO organization_role_permissions
             (id,"organizationId","organizationRoleId",capability,effect)
           SELECT $1 || ':' || cap,$2,$1,cap,'ALLOW' FROM unnest($3::text[]) AS cap
           ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
          [roleId, organizationId, [...new Set([...template.capabilities, 'pharmacy:counter'])]]
        );

        // Extend the existing counter seed by one branch. Copy the OTC receiving and
        // pack-opening movements (not the balance); normal ledger triggers project the stock.
        await db.query(
          `INSERT INTO pharmacy_branches
             (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
           VALUES ($1,$2,'J14-2',$3,'Synthetic Annex','Lahore','PB',now())
           ON CONFLICT (id) DO NOTHING`,
          [annex.id, organizationId, annex.name]
        );
        await db.query(
          `INSERT INTO pharmacy_stock_locations
             (id,"organizationId","branchId",code,name,kind,"updatedAt")
           VALUES ($1,$2,$3,'J14-STORE','Annex store','STORE',now())
           ON CONFLICT (id) DO NOTHING`,
          [annex.locationId, organizationId, annex.id]
        );
        await db.query(
          `UPDATE pharmacy_branches SET "defaultStockLocationId"=$1
           WHERE id=$2 AND "organizationId"=$3`,
          [annex.locationId, annex.id, organizationId]
        );
        const lot = await db.query(
          `INSERT INTO pharmacy_inventory_lots
             (id,"organizationId","branchId","manufacturingBatchId","packLevelId","unitsPerPack",
              "supplierName","supplierInvoiceRef","unitCostMinor","printedMrpMinor",
              "receivedExpiresAt","receivedExpiryPrecision","receivedAt","updatedAt")
           SELECT $1,"organizationId",$2,"manufacturingBatchId","packLevelId","unitsPerPack",
             'Synthetic Journey Distributors','JOURNEY-14-ANNEX',"unitCostMinor","printedMrpMinor",
             "receivedExpiresAt","receivedExpiryPrecision","receivedAt",now()
           FROM pharmacy_inventory_lots
           WHERE "organizationId"=$3 AND "branchId"=$4 AND "manufacturingBatchId"=$5
           ON CONFLICT (id) DO NOTHING`,
          [annexLot, annex.id, organizationId, main.id, otc.batchId]
        );
        if (lot.rowCount === 1) {
          for (const kind of ['RECEIPT', 'BREAK_PACK']) {
            const movement = await db.query(
              `INSERT INTO pharmacy_stock_movements
                 (id,"organizationId","branchId","inventoryLotId","stockLocationId",kind,disposition,
                  "quantityUnits","sealedPackDelta","looseUnitDelta","actorId","idempotencyKey","occurredAt")
               SELECT $1,m."organizationId",$2,$3,$4,m.kind,m.disposition,m."quantityUnits",
                 m."sealedPackDelta",m."looseUnitDelta",m."actorId",$1,m."occurredAt"
               FROM pharmacy_stock_movements m
               JOIN pharmacy_inventory_lots l ON l.id=m."inventoryLotId"
                   AND l."organizationId"=m."organizationId" AND l."branchId"=m."branchId"
               WHERE m."organizationId"=$5 AND m."branchId"=$6 AND l."manufacturingBatchId"=$7
                 AND m."stockLocationId"=$8 AND m.kind::text=$9 AND m.disposition='AVAILABLE'`,
              [
                `journey-14-annex-${kind}`,
                annex.id,
                annexLot,
                annex.locationId,
                organizationId,
                main.id,
                otc.batchId,
                main.locationId,
                kind,
              ]
            );
            if (movement.rowCount !== 1)
              throw new Error(`Expected one seeded OTC ${kind} movement.`);
          }
        }

        await db.query(
          `INSERT INTO users
             (id,"organizationId","organizationRoleId",name,email,password,role,department,title,status,"updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,'EMPLOYEE','LEADERSHIP','Pharmacy Manager','ACTIVE',now())
           ON CONFLICT (id) DO NOTHING`,
          [manager.id, organizationId, roleId, manager.name, manager.email, hashSync(password, 10)]
        );
        await db.query(
          `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId","updatedAt")
           VALUES ($1,$2,$3,$4,now()) ON CONFLICT (id) DO NOTHING`,
          [`assignment_${manager.id}`, organizationId, site.id, manager.id]
        );
        await db.query(
          `INSERT INTO restaurant_staff_profiles (id,"organizationId","userId","displayName","updatedAt")
           VALUES ($1,$2,$3,$4,now()) ON CONFLICT (id) DO NOTHING`,
          [staffId, organizationId, manager.id, manager.name]
        );
        await db.query(
          `INSERT INTO restaurant_operator_credentials (id,"organizationId","staffProfileId",type,"credentialHash","updatedAt")
           VALUES ($1,$2,$3,'PIN',$4,now()) ON CONFLICT (id) DO NOTHING`,
          [`pin_${manager.id}`, organizationId, staffId, hashSync(manager.pin, 10)]
        );
      });

      // Same synthetic licensing and coverage shape as the existing counter spec.
      await scoped(async (db) => {
        await db.query(
          `INSERT INTO pharmacy_jurisdiction_rule_sets
          (id,code,version,"effectiveFrom","licenceCategories","permittedSchedules",
           "prescriptionOnlyClasses","prescriptionRetentionDays","controlledRegisterFlags",
           "pharmacistCoverageRule","recordRetentionByClass")
          VALUES ($1,'PHARMACY-JOURNEY-14',1,'2026-09-01',
            '{"provisional":false,"values":["PHARMACY"]}', '{"provisional":false,"values":["RX"]}',
            '{"provisional":false,"values":[]}', '{"provisional":false,"values":{}}',
            '{"provisional":false,"values":{}}',
            '{"provisional":false,"values":{"presenceHours":{"timeZone":"Asia/Karachi","windows":[{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"24:00"}]}}}',
            '{"provisional":false,"values":{}}') ON CONFLICT (id) DO NOTHING`,
          [jurisdictionId]
        );
        await db.query(
          `INSERT INTO pharmacy_branch_regulatory_profiles
             (id,"organizationId","branchId",version,"effectiveFrom","provinceCode","jurisdictionRuleSetId",
              premises,"licenceCategory","licenceNumber","licenceValidFrom","licenceValidTo",
              "licenceEvidenceFileRef","permittedSchedules","qualifiedPersonRegistration",
              "qualifiedPersonValidFrom","qualifiedPersonValidTo","qualifiedPersonCoverageRosterRef",
              "fiscalStatus","retentionPolicy")
           SELECT $1,"organizationId",id,1,'2026-09-01',"provinceCode",$2,
             jsonb_build_object('addressLine',"addressLine",'city',city),
             'PHARMACY','JOURNEY-14-SYNTHETIC','2026-09-01','2040-01-01',
             'evidence://journey-14/licence',ARRAY['RX'],'JOURNEY-14-SYNTHETIC','2026-09-01',
             '2040-01-01','evidence://journey-14/roster','REGISTERED','{}'
           FROM pharmacy_branches WHERE "organizationId"=$3 AND id=$4
           ON CONFLICT (id) DO NOTHING`,
          [`regulatory_journey_14_${site.id}`, jurisdictionId, organizationId, site.id]
        );
      }, true);
      return manager;
    },

    readDay(site: Branch, date: string) {
      const branch = [organizationId, site.id];
      const day = [...branch, date];
      // Read-only evidence across the two branches; the app and browser do not use this context.
      return scoped(async (db) => {
        const stock = await db.query(
          `SELECT b."onHandUnits" FROM pharmacy_stock_balances b
           JOIN pharmacy_inventory_lots l ON l.id=b."inventoryLotId"
               AND l."organizationId"=b."organizationId" AND l."branchId"=b."branchId"
           WHERE b."organizationId"=$1 AND b."branchId"=$2 AND b."stockLocationId"=$3
             AND l."manufacturingBatchId"=$4 AND b.disposition='AVAILABLE'`,
          [...branch, site.locationId, otc.batchId]
        );
        const sales = await db.query<{ id: string; receiptNumber: number | null }>(
          `SELECT id,"receiptNumber",status,"createdByUserId" FROM pharmacy_sales
           WHERE "organizationId"=$1 AND "branchId"=$2
             AND ("businessDate"=$3 OR "businessDate" IS NULL) ORDER BY "receiptNumber"`,
          day
        );
        const tenders = await db.query(
          `SELECT "saleId",type,"amountMinor","cashReceivedMinor","changeGivenMinor","actorId","drawerSessionId"
           FROM pharmacy_tenders WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3
           ORDER BY "createdAt"`,
          day
        );
        const drawers = await db.query<{ id: string }>(
          `SELECT id,status,"countedCashMinor","closedByActorId" FROM pharmacy_drawer_sessions
           WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3 ORDER BY "openedAt"`,
          day
        );
        const closes = await db.query<Close>(
          `SELECT * FROM pharmacy_daily_closes
           WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3 ORDER BY sequence`,
          day
        );
        const reopens = await db.query<Reopen>(
          `SELECT id,"closeId","actorId",reason,"createdAt" FROM pharmacy_day_reopens
           WHERE "organizationId"=$1 AND "branchId"=$2 AND "businessDate"=$3 ORDER BY "createdAt"`,
          day
        );
        return {
          stock: stock.rows,
          sales: sales.rows,
          tenders: tenders.rows,
          drawers: drawers.rows,
          closes: closes.rows,
          reopens: reopens.rows,
        };
      }, true);
    },

    readReopenAudit(actorId: string) {
      return scoped(
        async (db) =>
          (
            await db.query(
              `SELECT "actorId",outcome,"errorCode","targetType","targetId",metadata,input FROM audit_logs
         WHERE "organizationId"=$1 AND "actorId"=$2 AND action='pharmacySales.reopenDay'`,
              [organizationId, actorId]
            )
          ).rows,
        true
      );
    },

    close: () => pool.end(),
  };
}
