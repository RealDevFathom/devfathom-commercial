import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { workspaceTutorials } from '@/lib/demo/tutorials';
import { CashCheck } from '../cash-check';
import { TutorialPlayer } from '../tutorial-player';
import { notFound } from 'next/navigation';
import { AgencyDemo } from '../agency';
import { demos, isDemoVertical } from '@/lib/demo/public-demos';
import { HotelDemo } from '../hotel';
import { PharmacyDemo } from '../pharmacy';
import { RestaurantDemo } from '../restaurant';
import { UniversityDemo } from '../university';

const workflows = {
  agency: AgencyDemo,
  restaurant: RestaurantDemo,
  university: UniversityDemo,
  pharmacy: PharmacyDemo,
  hotel: HotelDemo,
};

type Props = {
  params: Promise<{ vertical: string }>;
  searchParams: Promise<{ mode?: string; tour?: string }>;
};

export async function generateMetadata({ params }: Props) {
  const { vertical } = await params;
  if (!isDemoVertical(vertical)) notFound();
  const demo = demos[vertical];
  return { title: demo.name + ' demo', description: demo.description };
}

export default async function DemoPage({ params, searchParams }: Props) {
  const { vertical } = await params;
  if (!isDemoVertical(vertical)) notFound();
  const { tour, mode } = await searchParams;
  if (vertical === 'pharmacy' && mode === 'check') return <CashCheck />;
  if (mode === 'practice') {
    const Workflow = workflows[vertical];
    return (
      <div className="mx-auto max-w-[1240px] px-4 py-4 sm:px-8 sm:py-6">
        <Link
          href={`/demo?workspace=${vertical}`}
          className={buttonVariants({ variant: 'ghost', size: 'touch', className: 'mb-3' })}
        >
          <ArrowLeft aria-hidden /> Back to tutorials
        </Link>
        <Workflow />
      </div>
    );
  }

  const topics = workspaceTutorials(vertical);
  const topic = tour ? topics.find((t) => t.id === tour) : topics[0];
  if (!topic) notFound();
  return (
    <TutorialPlayer
      key={topic.id + mode}
      tour={topic}
      next={topics[topics.indexOf(topic) + 1]}
      video={mode === 'video'}
    />
  );
}
