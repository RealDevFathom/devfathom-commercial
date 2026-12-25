import { notFound } from 'next/navigation';
import Link from 'next/link';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import {
  withUniversityStaff,
  canAccessOffice,
  UniversityAccessError,
} from '@/lib/university/access';
import { isDesignatedReviewer } from '@/lib/university/evidence';
import { admissionsOffice } from '@/lib/university/academics';
import { ReviewForm } from './review-form';
export default async function Page({ params }: { params: Promise<{ person: string }> }) {
  const { person } = await params;
  const info = await withUniversityStaff(async (ctx) => {
    if (!canAccessOffice(ctx, admissionsOffice) || !(await isDesignatedReviewer(ctx)))
      throw new UniversityAccessError();
    const [row] = await ctx.db.$queryRaw<
      { full_name: string; identity_kind: string | null; status: string | null }[]
    >`SELECT p.full_name,p.identity_kind,(SELECT kind FROM university_identity_reviews r WHERE r.organization_id=p.organization_id AND r.person_id=p.id AND r.revision=p.identity_revision AND r.kind IN ('VERIFIED','CORRECTION') ORDER BY occurred_at DESC,r.id DESC LIMIT 1) AS status FROM university_people p WHERE organization_id=${ctx.organizationId} AND p.id=${person}`;
    if (!row) return null;
    const requirements = await ctx.db.$queryRaw<{ label: string; required_documents: string[] }[]>`
      SELECT i.label,i.required_documents FROM university_applications a JOIN university_intakes i
      ON (a.organization_id,a.intake_id)=(i.organization_id,i.id) WHERE a.organization_id=${ctx.organizationId}
      AND a.person_id=${person} ORDER BY a.submitted_at DESC`;
    const history = await ctx.db.$queryRaw<{ kind: string; occurred_at: Date; revision: number }[]>`
      SELECT kind,occurred_at,revision FROM university_identity_reviews
      WHERE organization_id=${ctx.organizationId} AND person_id=${person}
      ORDER BY occurred_at DESC,id DESC LIMIT 30`;
    return { row, admin: ctx.admin, requirements, history };
  }).catch((e) => {
    if (e instanceof UniversityAccessError) notFound();
    throw e;
  });
  if (!info) notFound();
  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Admissions"
        heading="Identity evidence"
        description={info.row.full_name}
      />
      <SectionCard title={info.row.identity_kind ?? 'No document supplied'}>
        <p>{info.row.status ?? 'Awaiting review'}</p>
        {info.requirements.map((i, index) => (
          <p key={index}>
            {i.label} · Required evidence — {i.required_documents.join(', ')}
          </p>
        ))}
        <Link
          className="underline"
          href={'/university/admissions/documents?person=' + encodeURIComponent(person)}
        >
          Supporting documents
        </Link>
      </SectionCard>
      <SectionCard title="Review decision">
        <ReviewForm person={person} admin={info.admin} />
      </SectionCard>
      {info.history.length > 0 && (
        <SectionCard title="Identity review history">
          <ul className="space-y-2">
            {info.history.map((entry, index) => (
              <li key={index}>
                {entry.kind} · Revision {entry.revision} ·{' '}
                {entry.occurred_at.toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}
              </li>
            ))}
          </ul>
        </SectionCard>
      )}
    </div>
  );
}
