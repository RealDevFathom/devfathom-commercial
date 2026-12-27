import Image from 'next/image';
import Link from 'next/link';
import { ArrowRight, CirclePlay, MousePointerClick, Sparkles, FileChartColumn } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { Eyebrow } from '@/components/ui/eyebrow';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { demos, isDemoVertical, type DemoVertical } from '@/lib/demo/public-demos';
import { timestamp, tutorialPath, tutorials, workspaceTutorials } from '@/lib/demo/tutorials';

export const metadata = {
  title: 'Interactive demos',
  description:
    'Explore DevFathom for pharmacies, restaurants, hotels, universities and agencies with guided tours and captioned videos.',
};

const workspaces = Object.keys(demos) as DemoVertical[];

export default async function DemoDirectory({
  searchParams,
}: {
  searchParams: Promise<{ workspace?: string }>;
}) {
  const { workspace } = await searchParams;
  const selected = workspace && isDemoVertical(workspace) ? workspace : null;
  const assistant = workspace === 'assistant';
  const reports = workspace === 'reports';
  const activeFilter = assistant || reports ? workspace : selected;
  return (
    <>
      <PageHeader
        eyebrow="Interactive demos"
        heading="Choose a workspace"
        description={`Explore ${tutorials.length} guided workflows with sample data, including ${tutorials.filter((t) => t.assistant).length} Ask Fathom conversations. Each tour includes a captioned video.`}
        showMarker={false}
        className="mb-4 border-0 pb-0"
      />
      <nav className="mb-6 flex flex-wrap gap-2" aria-label="Filter by workspace">
        {[null, 'assistant', 'reports', ...workspaces].map((vertical) => (
          <Link
            key={vertical ?? 'all'}
            href={vertical ? `/demo?workspace=${vertical}` : '/demo'}
            aria-current={vertical === activeFilter ? 'page' : undefined}
            className={buttonVariants({
              variant: vertical === activeFilter ? 'default' : 'outline',
              size: 'touch',
            })}
          >
            {vertical === 'assistant' ? (
              <>
                <Sparkles aria-hidden /> Ask Fathom
              </>
            ) : vertical === 'reports' ? (
              <>
                <FileChartColumn aria-hidden /> Reports &amp; closing
              </>
            ) : vertical && isDemoVertical(vertical) ? (
              demos[vertical].name
            ) : (
              'All'
            )}
          </Link>
        ))}
      </nav>
      {(!selected || selected === 'pharmacy') && (
        <SectionCard className="mb-6 flex flex-wrap items-center justify-between gap-4 sm:p-6">
          <div className="max-w-xl">
            <Eyebrow>Ask Fathom / Cash reconciliation</Eyebrow>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight">
              The branch balances. Do both drawers?
            </h2>
            <p className="mt-2 text-text-body">
              Follow a sample conversation to find two offsetting differences, then change the
              counts and run the same cash checks yourself.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link
              href="/demo/pharmacy?tour=drawer-check"
              className={buttonVariants({ size: 'touch' })}
            >
              <Sparkles aria-hidden /> Start AI tour
            </Link>
            <Link
              href="/demo/pharmacy?tour=day-close&mode=video"
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
            >
              <CirclePlay aria-hidden /> Watch day close
            </Link>
            <Link
              href="/demo/pharmacy?mode=check"
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
            >
              Try a cash check <ArrowRight aria-hidden />
            </Link>
          </div>
        </SectionCard>
      )}
      <div className="space-y-6">
        {(selected ? [selected] : workspaces).map((vertical, index) => {
          const topics = workspaceTutorials(vertical).filter((t) =>
            assistant ? t.assistant : reports ? t.report : true
          );
          if (!topics.length) return null;
          const filtered = assistant || reports;
          const preview = filtered
            ? topics[0].id + '/1'
            : vertical === 'pharmacy'
              ? 'cash/1'
              : vertical === 'university'
                ? 'register/2'
                : topics[0].id + '/1';
          const name = demos[vertical].name;
          return (
            <SectionCard
              key={vertical}
              className="grid items-start gap-5 p-4 sm:p-6 lg:grid-cols-2 lg:gap-8"
            >
              <Link
                href={filtered ? tutorialPath(topics[0]) : `/demo/${vertical}`}
                className="group rounded-lg lg:sticky lg:top-6 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                <Image
                  unoptimized
                  width={1440}
                  height={900}
                  loading={index === 0 ? 'eager' : 'lazy'}
                  src={`/demo/tours/${vertical}/${preview}.webp`}
                  alt={`${name} workspace`}
                  className="w-full rounded-lg border border-border-subtle group-hover:border-border-strong"
                />
                <span className="mt-3 flex items-center gap-2 text-sm font-semibold text-accent-brand group-hover:underline">
                  <MousePointerClick aria-hidden size={18} /> Start {name} tour{' '}
                  <ArrowRight aria-hidden size={16} />
                </span>
              </Link>
              <div>
                <Eyebrow>{topics.length} tutorials</Eyebrow>
                <h2 className="mt-1 mb-4 text-3xl font-semibold tracking-tight">{name}</h2>
                <ul className="divide-y divide-border-subtle border-t border-border-subtle">
                  {topics.map((tour) => (
                    <li key={tour.id} className="flex items-center gap-2 py-2">
                      <Link
                        className="flex min-h-11 flex-1 flex-col justify-center rounded-control font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        href={tutorialPath(tour)}
                        prefetch={false}
                      >
                        {tour.title}
                        <span className="text-sm font-normal text-text-muted">
                          {tour.assistant && (
                            <span className="mr-2 font-semibold text-accent-brand">Ask Fathom</span>
                          )}
                          {tour.steps.length} guided steps
                        </span>
                      </Link>
                      <Link
                        href={tutorialPath(tour, true)}
                        prefetch={false}
                        aria-label={`Watch ${tour.title}, ${timestamp(tour.duration)}`}
                        className={buttonVariants({
                          variant: 'outline',
                          size: 'touch',
                          className: 'tabular-nums',
                        })}
                      >
                        <CirclePlay aria-hidden /> {timestamp(tour.duration)}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            </SectionCard>
          );
        })}
      </div>
    </>
  );
}
