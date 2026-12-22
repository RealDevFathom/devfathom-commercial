import 'server-only';
import { sendEmail } from '@/lib/email';
import { hasModule, resolveOrganizationEntitlements } from '@/lib/entitlements';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';

export async function queueFeeReminders(db: ScopedDb, org: string) {
  return db.$executeRaw`
    INSERT INTO university_learner_notices (organization_id,person_id,kind,source_key,message_en,message_ur)
    SELECT DISTINCT c.organization_id,c.person_id,'FEES',c.due_date::text,
      'A fee payment is due by '||c.due_date::text||'. Check your current balance in Fee challans.',
      'فیس کی آخری تاریخ '||c.due_date::text||' ہے۔ اپنا موجودہ بقایا فیس چالان میں دیکھیں۔'
    FROM university_challans c
    WHERE c.organization_id=${org} AND c.due_date BETWEEN (now() AT TIME ZONE 'Asia/Karachi')::date
      AND (now() AT TIME ZONE 'Asia/Karachi')::date+3
    AND (SELECT sum(CASE WHEN e.debit_account='STUDENT_RECEIVABLE' THEN e.amount_paisa
      WHEN e.credit_account='STUDENT_RECEIVABLE' THEN -e.amount_paisa ELSE 0 END)
      FROM university_finance_entries e WHERE (e.organization_id,e.reference)=(c.organization_id,c.reference))>0
    ON CONFLICT DO NOTHING`;
}

type Notice = { id: string; email: string; attempts: number; kind: string };
export async function claimNotices(db: ScopedDb, org: string, kinds: string[]) {
  // Lease work and commit before contacting the mail provider. A failed or
  // interrupted attempt becomes eligible again with a capped backoff.
  return db.$queryRaw<Notice[]>`
    WITH pending AS (SELECT n.id,p.email FROM university_learner_notices n JOIN university_people p
      ON (p.organization_id,p.id)=(n.organization_id,n.person_id)
      WHERE n.organization_id=${org} AND n.sent_at IS NULL AND n.next_attempt_at<=now()
        AND n.kind IN (SELECT jsonb_array_elements_text(${JSON.stringify(kinds)}::jsonb))
        AND NOT EXISTS (SELECT FROM university_account_recoveries r WHERE r.organization_id=n.organization_id
          AND r.person_id=n.person_id AND r.status='APPROVED' AND r.expires_at>now())
      ORDER BY n.next_attempt_at,n.id LIMIT 100 FOR UPDATE OF n SKIP LOCKED)
    UPDATE university_learner_notices n SET attempts=n.attempts+1,
      next_attempt_at=now()+interval '10 minutes'*power(2,least(n.attempts,5))
      FROM pending WHERE n.organization_id=${org} AND pending.id=n.id
      RETURNING n.id,pending.email,n.attempts,n.kind`;
}

const subject: Record<string, string> = {
  FEES: 'Fee reminder | فیس کی یاد دہانی',
  ADMISSION: 'Application update | درخواست کی نئی اطلاع',
  CORRECTION: 'Admissions update | داخلہ کی اطلاع',
  RESULT: 'Result available | نتیجہ جاری ہو گیا',
  TIMETABLE: 'Timetable change | ٹائم ٹیبل میں تبدیلی',
  ANNOUNCEMENT: 'New announcement | نیا اعلان',
};
export async function deliverUniversityNotices() {
  const orgs = await withPlatformDb(
    (db) => db.$queryRaw<{ id: string; name: string }[]>`
    SELECT id,"displayName" AS name FROM organizations WHERE vertical='UNIVERSITY'
    AND status IN ('ACTIVE','GRACE') AND NOT "isDemo" ORDER BY id LIMIT 12 OFFSET (
      SELECT (floor(extract(epoch FROM now())/300)::bigint % greatest(1,ceil(count(*)::numeric/12)::bigint))*12
      FROM organizations WHERE vertical='UNIVERSITY' AND status IN ('ACTIVE','GRACE') AND NOT "isDemo")`
  );
  let sent = 0,
    failed = 0;
  for (const org of orgs) {
    try {
      const notices = await withTenantDb(
        org.id,
        async (db) => {
          const ent = await resolveOrganizationEntitlements(org.id, db);
          if (!hasModule(ent, 'university-core')) return [];
          const kinds = ['ANNOUNCEMENT'];
          if (hasModule(ent, 'university-admissions')) kinds.push('ADMISSION', 'CORRECTION');
          if (hasModule(ent, 'university-academics')) kinds.push('RESULT', 'TIMETABLE');
          if (hasModule(ent, 'university-finance')) {
            kinds.push('FEES');
            await queueFeeReminders(db, org.id);
          }
          return claimNotices(db, org.id, kinds);
        },
        { skipDrain: true }
      );
      for (let i = 0; i < notices.length; i += 5) {
        await Promise.all(
          notices.slice(i, i + 5).map(async (notice) => {
            try {
              // One recipient per message. No marks, balances, applicant documents,
              // staff-authored text or identity numbers leave the tenant portal.
              await sendEmail({
                to: { email: notice.email },
                subject: subject[notice.kind],
                text:
                  org.name +
                  '\nSign in to your university portal to review your inbox.\nاپنی اطلاعات کے لیے یونیورسٹی پورٹل میں داخل ہوں۔',
              });
              await withTenantDb(
                org.id,
                (db) => db.$executeRaw`UPDATE university_learner_notices SET sent_at=now()
              WHERE organization_id=${org.id} AND id=${notice.id} AND attempts=${notice.attempts}`,
                { skipDrain: true }
              );
              sent++;
            } catch {
              failed++;
            }
          })
        );
      }
    } catch {
      failed++;
    }
  }
  return { tenants: orgs.length, sent, failed };
}
