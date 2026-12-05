import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import {
  withUniversityStaff,
  canAccessOffice,
  bindOfficeScope,
  UniversityAccessError,
} from '@/lib/university/access';
import { admissionsOffice } from '@/lib/university/academics';
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ person?: string; q?: string }>;
}) {
  const { person, q } = await searchParams;
  const query = typeof q === 'string' ? q.trim().slice(0, 120) : '';
  const { documents, applicants } = await withUniversityStaff(async (ctx) => {
    if (!canAccessOffice(ctx, admissionsOffice)) throw new UniversityAccessError();
    await bindOfficeScope(ctx, admissionsOffice);
    const applicants =
      query.length >= 2
        ? await ctx.db.$queryRaw<
            { id: string; name: string; email: string }[]
          >`SELECT id,full_name AS name,email FROM university_people
      WHERE organization_id=${ctx.organizationId} AND (strpos(lower(full_name),lower(${query}))>0 OR starts_with(lower(email),lower(${query})))
      ORDER BY full_name,email LIMIT 30`
        : [];
    const documents = await ctx.db.$queryRaw<
      { id: string; person_id: string; full_name: string; label: string; filename: string }[]
    >`SELECT d.id,p.id AS person_id,p.full_name,d.label,d.filename FROM university_documents d JOIN university_people p ON (p.organization_id,p.id)=(d.organization_id,d.person_id) WHERE d.organization_id=${ctx.organizationId} AND d.complete AND (${person ?? null}::text IS NULL OR p.id=${person ?? null}) ORDER BY d.created_at DESC LIMIT 250`;
    return { documents, applicants };
  }).catch((e) => {
    if (e instanceof UniversityAccessError) notFound();
    throw e;
  });
  return (
    <div className="space-y-4">
      <PageHeader eyebrow="Admissions" heading="Application documents" />
      <SectionCard title="Review applicant identity">
        <form className="flex flex-wrap items-end gap-3" method="get">
          <label>
            Applicant name or email
            <Input
              type="search"
              name="q"
              defaultValue={query}
              className="min-h-11"
              minLength={2}
              maxLength={120}
            />
          </label>
          <Button type="submit" className="min-h-11">
            Find applicant
          </Button>
        </form>
        {query.length >= 2 &&
          (applicants.length ? (
            <ul className="mt-4 space-y-2">
              {applicants.map((p) => (
                <li key={p.id}>
                  <Link
                    className="underline"
                    href={'/university/admissions/documents/identity/' + encodeURIComponent(p.id)}
                  >
                    {p.name || p.email}
                    {p.name ? ' · ' + p.email : ''}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">No matching applicants.</p>
          ))}
        {person && (
          <Link
            className="underline"
            href={'/university/admissions/documents/identity/' + encodeURIComponent(person)}
          >
            Inspect applicant evidence
          </Link>
        )}
      </SectionCard>
      <SectionCard title="Submitted documents">
        {!documents.length && <p>No documents are available.</p>}
        <ul className="space-y-3">
          {documents.map((d) => (
            <li key={d.id}>
              <span>
                <Link
                  className="underline"
                  href={
                    '/university/admissions/documents/identity/' + encodeURIComponent(d.person_id)
                  }
                >
                  {d.full_name}
                </Link>{' '}
                · {d.label} ·{' '}
              </span>
              <a
                download
                className="underline"
                href={
                  '/university/admissions/documents/' +
                  encodeURIComponent(d.id) +
                  '?person=' +
                  encodeURIComponent(d.person_id)
                }
              >
                {d.filename}
              </a>
            </li>
          ))}
        </ul>
      </SectionCard>
    </div>
  );
}
