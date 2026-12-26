import { bindOfficeScope, canAccessOffice, type StaffContext } from './access';
import { universityOffices } from './offices';
import { universityReadiness, universityModuleSetup } from './readiness';
import { hasModule } from '@/lib/entitlements';

export async function universityDashboard(ctx: StaffContext) {
  const { db, organizationId: org } = ctx;
  const visible = [...universityOffices].filter(([, o]) => canAccessOffice(ctx, o));
  const offices = visible.map(([key, o]) => ({ key, title: o.title, description: o.description }));
  const tasks: { label: string; value: number; href: string }[] = [];
  for (const [key, office] of visible) {
    await bindOfficeScope(ctx, office);
    if (key === 'admissions') {
      const [queue] = await db.$queryRaw<{ review: number; accepted: number }[]>`SELECT
      count(*) FILTER (WHERE status='SUBMITTED')::int review,
      count(*) FILTER (WHERE status='ACCEPTED')::int accepted
      FROM university_applications WHERE organization_id=${org}`;
      tasks.push(
        {
          label: 'Applications to assess',
          value: queue.review,
          href: '/university/admissions?queue=SUBMITTED',
        },
        {
          label: 'Accepted offers',
          value: queue.accepted,
          href: '/university/admissions?queue=ACCEPTED',
        }
      );
    }
    if (key === 'academics') {
      const [teaching] = await db.$queryRaw<{ scheduled: number; waiting: number }[]>`
       SELECT count(distinct s.id) FILTER (WHERE (now() AT TIME ZONE 'Asia/Karachi')::date BETWEEN t.starts_on AND t.ends_on AND t.closed_at IS NULL)::int scheduled,
       count(e.id) FILTER(WHERE e.status='WAITLISTED')::int waiting
       FROM university_sections s LEFT JOIN university_terms t USING (organization_id,term)
       LEFT JOIN university_enrollments e ON (e.organization_id,e.section_id)=(s.organization_id,s.id)
       WHERE s.organization_id=${org} AND (${ctx.roleKey !== 'university-instructor'} OR s.instructor_id=${ctx.userId})`;
      tasks.push(
        {
          label: 'Current sections',
          value: teaching.scheduled,
          href: '/university/academics/sections',
        },
        {
          label: 'Waiting for a seat',
          value: teaching.waiting,
          href: '/university/academics?queue=WAITLISTED',
        }
      );
    }
    if (key === 'finance') {
      const [money] = await db.$queryRaw<{ unmatched: number; refunds: number }[]>`SELECT
      (SELECT count(*)::int FROM university_bank_receipts WHERE organization_id=${org} AND status='UNMATCHED') unmatched,
      (SELECT count(*)::int FROM university_fee_refunds WHERE organization_id=${org} AND status='REQUESTED') refunds`;
      tasks.push(
        {
          label: 'Unmatched receipts',
          value: money.unmatched,
          href: '/university/finance?queue=UNMATCHED',
        },
        {
          label: 'Refund requests',
          value: money.refunds,
          href: '/university/finance?queue=REQUESTED',
        }
      );
    }
  }
  const checklist: Awaited<ReturnType<typeof universityReadiness>>['steps'] =
    ctx.admin && offices.some((o) => o.key === 'scopes')
      ? [
          ...(await universityReadiness(db, org)).steps,
          ...(await universityModuleSetup(db, org)),
        ].filter(
          (step) =>
            offices.some((o) => o.key === step.office) &&
            (!('requiresOffice' in step) || offices.some((o) => o.key === step.requiresOffice))
        )
      : [];
  return {
    offices,
    tasks,
    checklist,
    admissions: hasModule(ctx.entitlements, 'university-admissions'),
  };
}
