import Link from 'next/link';
import { PageHeader } from '@/components/ui/page-header';

export default function CourseUnavailable() {
  return (
    <main id="main-content" className="mx-auto max-w-5xl p-4 md:p-9">
      <PageHeader
        heading={
          <>
            Course unavailable{' '}
            <span lang="ur" dir="rtl" className="block mt-4">
              کورس دستیاب نہیں
            </span>
          </>
        }
      />
      <div className="flex flex-wrap justify-between gap-4">
        <Link className="inline-flex min-h-11 items-center underline" href="/student?lang=en">
          Return to the student portal
        </Link>
        <Link
          className="inline-flex min-h-11 items-center underline"
          lang="ur"
          dir="rtl"
          href="/student?lang=ur"
        >
          طلبہ پورٹل پر واپس جائیں
        </Link>
      </div>
    </main>
  );
}
