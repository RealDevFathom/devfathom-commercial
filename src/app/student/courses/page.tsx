import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { LearningError, readLearnerCourse, readLearnerCourses } from '@/lib/university/learning';
import type { Course, CourseWork } from '@/lib/university/learning';
import { PortalError } from '@/lib/university/portal';
import { withCourseSession } from './access';
import { AnswerForm } from './answer-form';

const navLink =
  'inline-flex min-h-11 items-center rounded-control px-3 text-sm font-semibold hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-primary aria-[current]:text-primary-foreground';
const coursePath = (lang: string, section?: string) =>
  '/student/courses?' +
  (section ? 'section=' + encodeURIComponent(section) + '&' : '') +
  'lang=' +
  lang;

function CourseItem({
  course,
  item,
  urdu,
  now,
}: {
  course: Course;
  item: CourseWork;
  urdu: boolean;
  now: Date;
}) {
  const t = (en: string, ur: string) => (urdu ? ur : en);
  const stamp = (date: Date) => (
    <time dateTime={date.toISOString()}>
      <bdi>
        {date.toLocaleString(urdu ? 'ur-PK' : 'en-PK', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: 'Asia/Karachi',
        })}{' '}
        {t('PKT', 'پاکستانی وقت')}
      </bdi>
    </time>
  );
  const { submission, dueAt } = item;
  const assignment = item.kind === 'ASSIGNMENT';
  const closed = course.closed || !dueAt || dueAt <= now;
  return (
    <article aria-labelledby={'title-' + item.id}>
      <SectionCard
        eyebrow={assignment ? t('Assignment', 'اسائنمنٹ') : t('Lesson', 'سبق')}
        title={<bdi id={'title-' + item.id}>{item.title}</bdi>}
        actions={
          assignment &&
          (submission ? (
            <StatusPill
              tone="success"
              status={
                submission.reviewedAt ? t('Reviewed', 'جائزہ مکمل') : t('Submitted', 'جمع ہو گیا')
              }
            />
          ) : closed ? (
            <StatusPill status={t('Closed', 'بند')} />
          ) : (
            <StatusPill status={t('To do', 'باقی ہے')} tone="warning" />
          ))
        }
      >
        <div className="grid gap-4">
          {dueAt && (
            <p className="text-sm font-semibold">
              {t('Due', 'آخری وقت')} · {stamp(dueAt)}
            </p>
          )}
          <p className="whitespace-pre-wrap leading-relaxed" dir="auto">
            {item.body}
          </p>
          {submission && (
            <div className="space-y-2 rounded-md bg-surface-sunken p-4">
              <h3 className="font-semibold">{t('Submitted answer', 'جمع شدہ جواب')}</h3>
              <p className="text-sm text-text-muted">{stamp(submission.submittedAt)}</p>
              <p className="whitespace-pre-wrap" dir="auto">
                {submission.body}
              </p>
              {submission.feedback && (
                <>
                  <h3 className="border-t border-border-default pt-3 font-semibold">
                    {t('Instructor feedback', 'استاد کی رائے')}
                  </h3>
                  {submission.reviewedAt && (
                    <p className="text-sm text-text-muted">{stamp(submission.reviewedAt)}</p>
                  )}
                  <p className="whitespace-pre-wrap" dir="auto">
                    {submission.feedback}
                  </p>
                </>
              )}
            </div>
          )}
          {assignment &&
            !submission?.reviewedAt &&
            (closed ? (
              <p className="text-sm text-text-muted">
                {t('Submissions are closed.', 'جواب جمع کرانے کا وقت ختم ہو گیا ہے۔')}
              </p>
            ) : (
              <AnswerForm
                key={submission?.revision ?? 0}
                sectionId={course.id}
                itemId={item.id}
                revision={submission?.revision ?? 0}
                initial={submission?.body ?? ''}
                urdu={urdu}
              />
            ))}
        </div>
      </SectionCard>
    </article>
  );
}

export default async function CoursesPage({
  searchParams,
}: {
  searchParams: Promise<{ section?: string | string[]; lang?: string | string[] }>;
}) {
  const { section, lang } = await searchParams;
  if (section !== undefined && (typeof section !== 'string' || !section)) notFound();
  const urdu = lang === 'ur';
  const language = urdu ? 'ur' : 'en';
  const t = (en: string, ur: string) => (urdu ? ur : en);
  const portal = '/student?lang=' + language;
  const data = await withCourseSession(async (ctx) =>
    section ? readLearnerCourse(ctx, section) : readLearnerCourses(ctx)
  ).catch((error) => {
    if (error instanceof PortalError && error.status === 401) redirect(portal);
    if (
      (error instanceof PortalError && error.status === 404) ||
      (error instanceof LearningError && (error.code === 'UNAVAILABLE' || error.code === 'INVALID'))
    )
      notFound();
    return null;
  });
  const detail = Array.isArray(data) ? null : data;
  const course = detail?.course;
  const now = new Date();
  return (
    <main
      id="main-content"
      lang={language}
      dir={urdu ? 'rtl' : 'ltr'}
      className="mx-auto min-h-screen max-w-5xl space-y-5 bg-background p-4 text-foreground [overflow-wrap:anywhere] md:p-9"
    >
      <nav
        aria-label={t('University portal', 'یونیورسٹی پورٹل')}
        className="flex flex-wrap items-center gap-1 py-3"
      >
        <Link href={portal} className={navLink}>
          {t('Student portal', 'طلبہ پورٹل')}
        </Link>
        <Link
          href={coursePath(language)}
          className={navLink}
          aria-current={section ? 'location' : 'page'}
        >
          {t('My courses', 'میرے کورسز')}
        </Link>
        <Link
          href={coursePath(urdu ? 'en' : 'ur', section)}
          lang={urdu ? 'en' : 'ur'}
          className={navLink + ' ms-auto underline'}
        >
          {t('اردو', 'English')}
        </Link>
      </nav>
      <PageHeader
        eyebrow={
          course ? (
            <bdi>
              {course.code} · {course.label} · {course.term}
            </bdi>
          ) : (
            t('Student portal', 'طلبہ پورٹل')
          )
        }
        heading={course ? <bdi>{course.name}</bdi> : t('My courses', 'میرے کورسز')}
        description={
          course
            ? course.closed
              ? t(
                  'This term has ended. You can still read course materials and feedback.',
                  'سمسٹر ختم ہو چکا ہے۔ کورس کا مواد اور استاد کی رائے اب بھی پڑھ سکتے ہیں۔'
                )
              : t(
                  'Read lessons, submit assignments and check instructor feedback.',
                  'اسباق پڑھیں، اسائنمنٹ جمع کریں اور استاد کی رائے دیکھیں۔'
                )
            : t(
                'Choose a course to see lessons, assignments and feedback.',
                'اسباق، اسائنمنٹس اور استاد کی رائے دیکھنے کے لیے کورس منتخب کریں۔'
              )
        }
      />
      {!data && (
        <SectionCard title={t('Courses temporarily unavailable', 'کورسز عارضی طور پر دستیاب نہیں')}>
          <p role="alert">
            {t('Please reload this page in a few minutes.', 'چند منٹ بعد صفحہ دوبارہ کھولیں۔')}
          </p>
        </SectionCard>
      )}
      {Array.isArray(data) && (
        <SectionCard title={t('Enrolled courses', 'رجسٹرڈ کورسز')}>
          {!data.length ? (
            <p>
              {t(
                'Your courses will appear here once enrollment is confirmed. You can check registration in the student portal.',
                'اندراج کی تصدیق کے بعد کورسز یہاں نظر آئیں گے۔ طلبہ پورٹل میں اندراج کی کیفیت دیکھیں۔'
              )}
            </p>
          ) : (
            <ul className="divide-y divide-border-subtle">
              {data.map((c) => (
                <li key={c.id}>
                  <Link
                    href={coursePath(language, c.id)}
                    prefetch={false}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-control p-3 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring active:bg-muted"
                  >
                    <span className="grid gap-1">
                      <strong className="underline underline-offset-4">
                        <bdi>{c.name}</bdi>
                      </strong>
                      <bdi className="text-sm text-text-muted">
                        {c.code} · {c.label} · {c.term}
                      </bdi>
                    </span>
                    {c.closed && <StatusPill status={t('Read only', 'صرف مطالعہ')} />}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      )}
      {detail &&
        (!detail.items.length ? (
          <SectionCard title={t('Course materials', 'کورس کا مواد')}>
            <p>
              {t(
                'Your instructor has not published any lessons or assignments yet.',
                'استاد نے ابھی کوئی سبق یا اسائنمنٹ جاری نہیں کی۔'
              )}
            </p>
          </SectionCard>
        ) : (
          detail.items.map((item) => (
            <CourseItem key={item.id} item={item} course={detail.course} urdu={urdu} now={now} />
          ))
        ))}
    </main>
  );
}
