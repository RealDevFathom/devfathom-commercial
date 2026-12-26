import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { StatusPill } from '@/components/ui/status-pill';
import {
  bindOfficeScope,
  canAccessOffice,
  UniversityAccessError,
  withUniversityStaff,
} from '@/lib/university/access';
import { academicsOffice } from '@/lib/university/academics';
import { readClass, type ClassQuery } from '@/lib/university/teaching';
import { Gradebook, Sheet, AssessmentForm } from './register';

export default async function SectionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const query: ClassQuery = Object.fromEntries(
    Object.entries(params).filter(([, v]) => typeof v === 'string')
  );
  const data = await withUniversityStaff(async (ctx) => {
    if (!canAccessOffice(ctx, academicsOffice)) throw new UniversityAccessError();
    await bindOfficeScope(ctx, academicsOffice);
    return {
      ...(await readClass(ctx, query)),
      instructor: ctx.roleKey === 'university-instructor',
    };
  }).catch((err) => {
    if (err instanceof UniversityAccessError) notFound();
    throw err;
  });
  const { current, choices, filter } = data;
  const sheet =
    query.sheet === 'grades' ? 'grades' : query.sheet === 'scores' ? 'scores' : 'attendance';
  const path = '/university/academics/sections';
  const url = (tab: string, page = 1) => ({
    pathname: path,
    query: { section: current?.id, q: filter, sheet: tab, meeting: query.meeting, page },
  });
  const tabs = [
    ['attendance', 'Attendance'],
    ['scores', 'Assessments'],
    ['grades', 'Gradebook'],
  ];
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/university/academics">Academic records</Link>}
        heading="Teaching workspace"
        description="Take attendance, enter assessment scores and review final grades for your sections."
      />
      <div className="grid min-w-0 gap-6">
        <SectionCard title="Find a section">
          <div className="grid min-w-0 gap-4 xl:grid-cols-[2fr_3fr]">
            <form method="get" className="flex min-w-0 flex-wrap items-end gap-2">
              <label className="grid min-w-0 flex-1 gap-1 text-sm">
                Course, section or term
                <Input
                  type="search"
                  name="q"
                  className="min-h-11"
                  defaultValue={filter}
                  maxLength={100}
                />
              </label>
              <Button type="submit" variant="outline" size="touch">
                Find
              </Button>
            </form>
            {choices.length > 0 ? (
              <form method="get" className="flex min-w-0 flex-wrap items-end gap-2">
                <input type="hidden" name="q" value={filter} />
                <input type="hidden" name="sheet" value={sheet} />
                <div className="grid min-w-0 flex-1 gap-1 text-sm">
                  <label htmlFor="section-picker">
                    {choices.length === 100 ? 'First 100 matches' : 'Section'}
                  </label>
                  <SelectField
                    id="section-picker"
                    name="section"
                    key={current?.id}
                    className="min-h-11 w-full"
                    defaultValue={current?.id}
                    wrapLabels
                  >
                    {choices.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.term} · {s.label}
                      </option>
                    ))}
                  </SelectField>
                </div>
                <Button type="submit" variant="outline" size="touch">
                  Open
                </Button>
              </form>
            ) : (
              <p className="self-end text-sm text-text-muted">
                No matching sections. Check the search or ask the registrar about your teaching
                assignment.
              </p>
            )}
          </div>
        </SectionCard>
        {current && data.rows && (
          <SectionCard
            eyebrow={current.term}
            title={current.label}
            actions={
              (data.instructor || current.closed) && (
                <>
                  {current.closed && <StatusPill status="Closed" />}
                  {data.instructor && (
                    <Link
                      className={buttonVariants({ variant: 'outline', size: 'touch' })}
                      href={{ pathname: path + '/course', query: { section: current.id } }}
                    >
                      Course materials
                    </Link>
                  )}
                </>
              )
            }
          >
            <nav
              aria-label="Teaching registers"
              className="mb-5 flex flex-wrap gap-4 border-b border-border-subtle"
            >
              {tabs.map(([key, name]) => (
                <Link
                  key={key}
                  href={url(key)}
                  aria-current={sheet === key ? 'page' : undefined}
                  className="inline-flex min-h-11 items-center border-b-2 border-transparent text-sm font-semibold text-text-muted hover:text-text-strong aria-[current=page]:border-primary aria-[current=page]:text-primary"
                >
                  {name}
                </Link>
              ))}
            </nav>
            {sheet === 'attendance' &&
              (data.meeting ? (
                <form method="get" className="mb-5 flex max-w-xl flex-wrap items-end gap-2">
                  <input type="hidden" name="q" value={filter} />
                  <input type="hidden" name="section" value={current.id} />
                  <div className="grid min-w-0 flex-1 gap-1 text-sm">
                    <label htmlFor="meeting-picker">Class meeting · Pakistan time</label>
                    <SelectField
                      id="meeting-picker"
                      className="min-h-11 w-full"
                      key={current.id}
                      name="meeting"
                      defaultValue={data.meeting.day + '_' + data.meeting.start}
                      wrapLabels
                    >
                      {data.meetings.map((m) => (
                        <option key={m.day + '_' + m.start} value={m.day + '_' + m.start}>
                          {m.label}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                  <Button type="submit" size="touch" variant="outline">
                    Load class
                  </Button>
                </form>
              ) : (
                <p className="text-sm text-text-muted">
                  Attendance opens when the first scheduled class begins.
                </p>
              ))}
            {sheet === 'scores' && (
              <AssessmentForm key={current.id} section={current} assessments={data.assessments} />
            )}
            {!data.rows.length ? (
              <p className="py-4 text-sm text-text-muted">
                {data.page > 1
                  ? 'No more registrations.'
                  : 'There are no enrolled students in this section.'}
              </p>
            ) : sheet === 'grades' ? (
              <Gradebook rows={data.rows} />
            ) : (
              <Sheet
                key={[sheet, current.id, data.meeting?.day, data.meeting?.start, data.page].join(
                  '/'
                )}
                attendance={sheet === 'attendance'}
                meeting={data.meeting}
                section={current}
                rows={data.rows}
                assessments={data.assessments}
              />
            )}
            {(sheet === 'grades' ||
              (sheet === 'scores' ? data.assessments.length > 0 : Boolean(data.meeting))) &&
              (data.page > 1 || data.more) && (
                <nav
                  aria-label="Roster pages"
                  className="flex flex-wrap items-center gap-4 pt-4 text-sm"
                >
                  {data.page > 1 && (
                    <Link
                      className="inline-flex min-h-11 items-center underline"
                      href={url(sheet, data.page - 1)}
                    >
                      Previous
                    </Link>
                  )}
                  Page {data.page}
                  {data.more && (
                    <Link
                      className="inline-flex min-h-11 items-center underline"
                      href={url(sheet, data.page + 1)}
                    >
                      Next
                    </Link>
                  )}
                </nav>
              )}
          </SectionCard>
        )}
      </div>
    </>
  );
}
