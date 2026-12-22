import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { demos, type DemoVertical } from '@/lib/demo/public-demos';
import { Storefront } from './storefront';

export const metadata = {
  title: 'Interactive demos',
  description:
    'Try DevFathom for pharmacies, restaurants, hotels, universities and agencies with sample data.',
};

export default function DemoDirectory() {
  return (
    <>
      <PageHeader
        eyebrow="Interactive demos"
        heading="Choose a workspace"
        description="Try a four-step demo with sample data. No sign-in required. Your changes stay in this tab."
        showMarker={false}
        className="mb-6 border-0 pb-0 sm:mb-8"
      />
      <div className="grid gap-4 md:grid-cols-2 lg:gap-5 xl:grid-cols-6">
        {(Object.keys(demos) as DemoVertical[]).map((vertical) => {
          const { name, description } = demos[vertical];
          return (
            <Link
              key={vertical}
              href={`/demo/${vertical}`}
              className="group min-w-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background md:max-xl:last:col-span-2 xl:col-span-2 xl:nth-last-[-n+2]:col-span-3"
            >
              <SectionCard className="grid h-full grid-cols-[32%_1fr] items-center gap-4 p-4 transition-colors group-hover:border-border-strong group-active:bg-surface-sunken lg:gap-5 lg:p-6 xl:grid-cols-[36%_1fr]">
                <Storefront vertical={vertical} />
                <div>
                  <h2 className="text-2xl font-semibold tracking-tight lg:text-3xl">{name}</h2>
                  <p className="mt-2 max-w-sm text-sm leading-relaxed text-text-muted lg:text-base">
                    {description}
                  </p>
                  <span className="mt-5 inline-flex items-center gap-2 text-sm font-semibold text-accent-brand group-hover:text-accent-brand-hover">
                    Start demo{' '}
                    <ArrowRight
                      aria-hidden
                      size={16}
                      className="motion-safe:transition-transform motion-safe:group-hover:translate-x-1"
                    />
                  </span>
                </div>
              </SectionCard>
            </Link>
          );
        })}
      </div>
    </>
  );
}
