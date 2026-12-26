import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BookOpen, ClipboardList } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { UniversityAccessError } from '@/lib/university/access';
import { LearningError, readStaffCourse, type LearningItem } from '@/lib/university/learning';
import { withInstructor } from './staff';
import { Editor, Feedback, Publish } from './forms';

const sections = '/university/academics/sections';
const pakistanTime = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Karachi',
});
const deadline = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Asia/Karachi',
});
const stamp = (date: Date) => pakistanTime.format(date) + ' PKT';

export default async function CoursePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const section = params.section;
  if (typeof section !== 'string' || !section) notFound();
  const item = typeof params.item === 'string' ? params.item : undefined;
  const page =
    typeof params.page === 'string' && /^[1-9]\d{0,4}$/.test(params.page) ? Number(params.page) : 1;
  const { course, items, reviews, more } = await withInstructor((ctx) =>
    readStaffCourse(ctx, section, params.reviews === '1' ? item : undefined, page)
  ).catch((error) => {
    if (error instanceof UniversityAccessError || error instanceof LearningError) notFound();
    throw error;
  });
  const base = sections + '/course?section=' + encodeURIComponent(section);
  const open = (material: LearningItem) =>
    base +
    '&item=' +
    encodeURIComponent(material.id) +
    (material.kind === 'ASSIGNMENT' && material.publishedAt ? '&reviews=1' : '');
  const selected = items.find((m) => m.id === item);
  if (item && !selected) notFound();
  const creating =
    !course.closed &&
    !selected &&
    items.length < 100 &&
    (params.new === 'lesson' || params.new === 'assignment');
  const editing = selected && !selected.publishedAt && !course.closed && params.edit === '1';
  const kind = selected?.kind ?? (params.new === 'assignment' ? 'ASSIGNMENT' : 'LESSON');
  const assignment = kind === 'ASSIGNMENT';
  const typeName = assignment ? 'assignment' : 'lesson';
  const draftCount = items.filter((m) => !m.publishedAt).length;

  return (
    <>
      <PageHeader
        className="[overflow-wrap:anywhere]"
        eyebrow={
          <Link
            className="hover:underline"
            href={{ pathname: sections, query: { section, q: course.code } }}
          >
            Teaching workspace
          </Link>
        }
        heading="Course materials"
        description={[course.code, course.name, course.label, course.term].join(' · ')}
        actions={
          course.closed ? (
            <StatusPill status="Closed term" />
          ) : items.length >= 100 ? (
            <p className="text-sm text-text-muted">This section has reached its 100-item limit.</p>
          ) : (
            <>
              <Link
                href={base + '&new=lesson'}
                className={buttonVariants({ variant: 'outline', size: 'touch' })}
              >
                <BookOpen aria-hidden />
                New lesson
              </Link>
              <Link
                href={base + '&new=assignment'}
                className={buttonVariants({ variant: 'outline', size: 'touch' })}
              >
                <ClipboardList aria-hidden />
                New assignment
              </Link>
            </>
          )
        }
      />
      <div className="grid min-w-0 items-start gap-5 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <SectionCard
          title="Lessons and assignments"
          eyebrow={
            items.length
              ? draftCount +
                (draftCount === 1 ? ' draft · ' : ' drafts · ') +
                (items.length - draftCount) +
                ' published'
              : undefined
          }
          className={creating || selected ? 'order-last lg:order-first' : undefined}
        >
          {!items.length ? (
            <p className="text-sm text-text-muted">
              {course.closed
                ? 'No materials were created for this section.'
                : 'Start with a lesson or assignment. Students cannot see drafts.'}
            </p>
          ) : (
            <nav
              aria-label="Section materials"
              className="grid divide-y divide-border-subtle text-sm"
            >
              {items.map((m) => (
                <Link
                  key={m.id}
                  href={open(m)}
                  prefetch={false}
                  aria-current={selected?.id === m.id ? 'page' : undefined}
                  className="grid min-w-0 gap-1.5 rounded-control p-3 hover:bg-surface-sunken aria-[current=page]:bg-surface-sunken aria-[current=page]:ring-1 aria-[current=page]:ring-border-strong"
                >
                  <span className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-text-muted">
                      {m.kind === 'LESSON' ? 'Lesson' : 'Assignment'}
                    </span>
                    {m.publishedAt ? (
                      <StatusPill tone="success" status="Published" />
                    ) : (
                      <StatusPill status="Draft" />
                    )}
                  </span>
                  <span className="font-semibold">{m.title}</span>
                  {m.dueAt && <span className="text-xs text-text-muted">Due {stamp(m.dueAt)}</span>}
                </Link>
              ))}
            </nav>
          )}
        </SectionCard>
        <div className="grid min-w-0 gap-5">
          {creating || editing ? (
            <SectionCard
              title={(editing ? 'Edit ' : 'New ') + typeName}
              eyebrow="Unpublished draft"
            >
              <Editor
                key={section + '/' + (selected?.id ?? kind) + '/' + selected?.revision}
                item={selected}
                sectionId={section}
                kind={kind}
                clientRequestKey={randomUUID()}
                deadline={selected?.dueAt ? deadline.format(selected.dueAt).replace(' ', 'T') : ''}
                cancel={selected ? open(selected) : base}
              />
            </SectionCard>
          ) : selected ? (
            <>
              <SectionCard
                eyebrow={
                  typeName +
                  (selected.publishedAt
                    ? ' · Published ' + stamp(selected.publishedAt)
                    : ' · Draft preview')
                }
                title={selected.title}
              >
                <div className="grid min-w-0 gap-5">
                  {selected.dueAt && (
                    <p className="text-sm font-semibold">Due {stamp(selected.dueAt)}</p>
                  )}
                  <p dir="auto" className="whitespace-pre-wrap text-sm leading-relaxed">
                    {selected.body}
                  </p>
                  {!selected.publishedAt && !course.closed && (
                    <Publish
                      key={selected.id + '/' + selected.revision}
                      sectionId={section}
                      itemId={selected.id}
                      revision={selected.revision}
                      assignment={assignment}
                      edit={open(selected) + '&edit=1'}
                    />
                  )}
                </div>
              </SectionCard>
              {assignment && selected.publishedAt && (
                <SectionCard title="Submissions">
                  {params.reviews !== '1' ? (
                    <Link className="underline" href={open(selected)}>
                      View submissions
                    </Link>
                  ) : (
                    <>
                      {!reviews.length && (
                        <p className="text-sm text-text-muted">
                          {page === 1
                            ? 'No students have submitted work yet.'
                            : 'No further submissions.'}
                        </p>
                      )}
                      <div className="divide-y divide-border-subtle">
                        {reviews.map((r) => (
                          <article key={r.id} className="grid min-w-0 gap-4 py-5 first:pt-0">
                            <header className="flex flex-wrap items-center justify-between gap-2">
                              <h3 className="font-semibold">{r.learner}</h3>
                              <span className="text-xs text-text-muted">
                                Submitted {stamp(r.submittedAt)}
                              </span>
                            </header>
                            <p
                              dir="auto"
                              className="rounded-sm bg-surface-sunken p-4 text-sm leading-relaxed whitespace-pre-wrap"
                            >
                              {r.body}
                            </p>
                            {r.feedback ? (
                              <div className="grid gap-2 text-sm">
                                <p role="status" className="font-semibold">
                                  Feedback sent {r.reviewedAt && stamp(r.reviewedAt)}
                                </p>
                                <p dir="auto" className="whitespace-pre-wrap">
                                  {r.feedback}
                                </p>
                              </div>
                            ) : (
                              !course.closed && (
                                <Feedback
                                  sectionId={section}
                                  submissionId={r.id}
                                  revision={r.revision}
                                />
                              )
                            )}
                          </article>
                        ))}
                      </div>
                      {(page > 1 || more) && (
                        <nav
                          aria-label="Submission pages"
                          className="flex flex-wrap items-center gap-4 text-sm"
                        >
                          {page > 1 && (
                            <Link
                              className="inline-flex min-h-11 items-center underline"
                              href={open(selected) + '&page=' + (page - 1)}
                            >
                              Previous
                            </Link>
                          )}
                          Page {page}
                          {more && (
                            <Link
                              className="inline-flex min-h-11 items-center underline"
                              href={open(selected) + '&page=' + (page + 1)}
                            >
                              Next
                            </Link>
                          )}
                        </nav>
                      )}
                    </>
                  )}
                </SectionCard>
              )}
            </>
          ) : (
            <SectionCard title={course.closed ? 'Closed term' : 'Course preview'}>
              <p className="text-sm text-text-muted">
                {course.closed
                  ? 'Materials and submissions are read-only.'
                  : items.length
                    ? 'Choose a draft to preview or publish it. Open a published assignment to review student work.'
                    : 'Save a draft to preview it here. Published materials appear in the student portal for enrolled students.'}
              </p>
            </SectionCard>
          )}
        </div>
      </div>
    </>
  );
}
