import Image from 'next/image';
import Link from 'next/link';
import { ArrowRight, CirclePlay, MousePointerClick } from 'lucide-react';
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
  return (
    <>
      <PageHeader
        eyebrow="Interactive demos"
        heading="Choose a workspace"
        description={`Follow highlighted controls in real DevFathom screens or watch a captioned video. Explore ${tutorials.length} workflows with sample data, no sign-in required.`}
        showMarker={false}
        className="mb-4 border-0 pb-0"
      />
      <nav className="mb-6 flex flex-wrap gap-2" aria-label="Filter by workspace">
        {[null, ...workspaces].map((vertical) => (
          <Link
            key={vertical ?? 'all'}
            href={vertical ? `/demo?workspace=${vertical}` : '/demo'}
            aria-current={vertical === selected ? 'page' : undefined}
            className={buttonVariants({
              variant: vertical === selected ? 'default' : 'outline',
              size: 'touch',
            })}
          >
            {vertical ? demos[vertical].name : 'All'}
          </Link>
        ))}
      </nav>
      <div className="space-y-6">
        {(selected ? [selected] : workspaces).map((vertical, index) => {
          const topics = workspaceTutorials(vertical);
          const preview =
            vertical === 'pharmacy'
              ? 'cash/1'
              : vertical === 'university'
                ? 'register/2'
                : topics[0].id + '/1';
          const name = demos[vertical].name;
          return (
            <SectionCard
              key={vertical}
              className="grid items-center gap-5 p-4 sm:p-6 lg:grid-cols-2 lg:gap-8"
            >
              <Link
                href={`/demo/${vertical}`}
                className="group rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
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
