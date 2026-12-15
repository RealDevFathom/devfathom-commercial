import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { DASHBOARD_KHATA_EVENT_LIMIT, khataHistoryWithinLimit, khataSettlements } from './reports';
import type { ChartId } from './visual-chart';
import type { visualDays } from './visual-profit-query';

const sql = Prisma.sql;
type Fact = {
  key: string;
  label: string;
  ref: string;
  detail: string;
  amount: bigint;
  base: bigint;
};
export async function creditFacts(
  db: ScopedDb,
  chart: ChartId,
  branches: string[],
  days: ReturnType<typeof visualDays>
) {
  // Khata is FORCE RLS for exactly one branch. No context change may escape the transaction.
  const rows = await db.$transaction(async (tx) => {
    const [previous] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT current_setting('app.current_branch_id',true) AS id`;
    const facts: Fact[] = [];
    try {
      for (const id of branches) {
        await tx.$queryRaw`SELECT set_config('app.current_branch_id',${id},true)`;
        const age = chart === 'creditAge';
        if (age && !(await khataHistoryWithinLimit(tx, id, DASHBOARD_KHATA_EVENT_LIMIT)))
          throw new RangeError('This credit history is too large for an age breakdown.');
        const daily = chart === 'creditDay';
        const charges = sql`SELECT ${daily ? sql`d.day` : sql`a.id`} AS key,${daily ? sql`d.day` : sql`a."displayName"`} AS label,
          e.id AS ref,concat(a."displayName",' · ',d.day) AS detail,
          CASE WHEN e.kind='CHARGE' THEN e."amountMinor" ELSE 0 END::bigint AS amount,
          CASE WHEN e.kind='PAYMENT' THEN e."amountMinor" ELSE 0 END::bigint AS base
          FROM jsonb_to_recordset(${JSON.stringify(days.filter((d) => d.id === id))}::jsonb) AS d(day text,start_at timestamp,stop_at timestamp)
          JOIN pharmacy_khata_events e ON e."organizationId"=current_setting('app.current_organization_id',true)
            AND e."branchId"=${id} AND e."occurredAt">=d.start_at AND e."occurredAt"<d.stop_at
          JOIN pharmacy_family_accounts a ON a."organizationId"=e."organizationId" AND a."branchId"=e."branchId" AND a.id=e."familyAccountId"
          WHERE e.kind='CHARGE' ${daily ? sql`OR (e.kind='PAYMENT' AND e.id NOT LIKE 'khata-refund:%')` : Prisma.empty}`;
        const overdue = sql`${khataSettlements(id)}, amounts AS (
          SELECT charge.id,charge."familyAccountId",charge."dueAt",GREATEST(charge."amountMinor"::bigint-COALESCE(payments.paid,0),0)::bigint AS amount
          FROM pharmacy_khata_events charge LEFT JOIN payments ON payments."organizationId"=charge."organizationId"
            AND payments."branchId"=charge."branchId" AND payments."settlesChargeId"=charge.id
          WHERE charge."organizationId"=current_setting('app.current_organization_id',true) AND charge."branchId"=${id}
            AND charge.kind='CHARGE' AND charge."dueAt"<=CURRENT_TIMESTAMP
          UNION ALL SELECT s.id,s."familyAccountId",NULL,s.amount FROM settlements s WHERE s.kind='DISHONOURED_CHEQUE'
            AND NOT EXISTS(SELECT 1 FROM pharmacy_khata_events c WHERE c."organizationId"=s."organizationId" AND c."branchId"=s."branchId" AND c.id=s."chargeId" AND c.kind='CHARGE')
        ), aged AS (
          SELECT *, CASE WHEN "dueAt" IS NULL THEN 'Due date unknown'
            WHEN "dueAt">CURRENT_TIMESTAMP-interval '30 days' THEN 'Under 30 days'
            WHEN "dueAt">CURRENT_TIMESTAMP-interval '60 days' THEN '30–59 days'
            WHEN "dueAt">CURRENT_TIMESTAMP-interval '90 days' THEN '60–89 days' ELSE '90 days or more' END AS age
          FROM amounts WHERE amount>0
        ) SELECT age AS key,age AS label,e.id AS ref,a."displayName" AS detail,e.amount,0::bigint AS base FROM aged e
          JOIN pharmacy_family_accounts a ON a."organizationId"=current_setting('app.current_organization_id',true) AND a."branchId"=${id} AND a.id=e."familyAccountId"`;
        const part = await tx.$queryRaw<Fact[]>(
          sql`SELECT * FROM (${age ? overdue : charges}) f LIMIT ${DASHBOARD_KHATA_EVENT_LIMIT + 1}`
        );
        if (facts.length + part.length > DASHBOARD_KHATA_EVENT_LIMIT)
          throw new RangeError('Choose a shorter period or one branch for credit activity.');
        facts.push(...part);
      }
    } finally {
      await tx.$queryRaw`SELECT set_config('app.current_branch_id',${previous?.id ?? ''},true)`;
    }
    return facts;
  });
  return sql`SELECT *, 0 AS excluded FROM jsonb_to_recordset(${JSON.stringify(rows, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}::jsonb)
    AS f(key text,label text,ref text,detail text,amount bigint,base bigint)`;
}
