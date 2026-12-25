'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, Check, Lightbulb, ListRestart } from 'lucide-react';

import { verticalCopy } from '@/app/login/vertical';
import { Button, buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { cn } from '@/lib/utils';
import { Storefront } from './storefront';
import { demos, type DemoVertical } from '@/lib/demo/public-demos';

export interface DemoStep {
  label: string;
  title: string;
  description: string;
  tip: string;
  action?: string;
}

export function SummaryRows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="divide-y divide-border-subtle text-sm">
      {rows.map(([label, value]) => (
        <div
          key={label}
          className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3"
        >
          <dt className="text-text-muted">{label}</dt>
          <dd className="ml-auto max-w-full text-right font-semibold text-text-strong tabular-nums">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

interface WalkthroughProps {
  vertical: DemoVertical;
  steps: readonly DemoStep[];
  step: number;
  onStep: (index: number) => void;
  children: ReactNode;
  summaryTitle: string;
  summary: ReactNode;
  blocked?: string;
}

export function Walkthrough({
  vertical,
  steps,
  step,
  onStep,
  children,
  summaryTitle,
  summary,
  blocked,
}: WalkthroughProps) {
  const [guided, setGuided] = useState(false);
  const demo = demos[vertical];
  const current = steps[step];
  const finished = step === steps.length - 1;
  const heading = useRef<HTMLSpanElement>(null);
  const previous = useRef(step);

  useEffect(() => {
    if (previous.current === step) return;
    previous.current = step;
    heading.current?.focus({ preventScroll: true });
    heading.current?.closest('main')?.scrollTo(0, 0);
  }, [step]);

  return (
    <>
      <PageHeader
        eyebrow={`${demo.name} / Interactive demo`}
        media={
          <div className="hidden w-32 lg:block">
            <Storefront vertical={vertical} />
          </div>
        }
        heading={demo.workspace}
        description={
          <>
            <span className="hidden sm:inline">{demo.description}</span>
            <span className="mt-1 block text-sm">
              Sample data only. Your changes won’t be saved.
            </span>
          </>
        }
        showMarker={false}
        className="mb-4 gap-3 border-0 pb-0 sm:mb-5 sm:flex-row sm:items-center sm:justify-between sm:[&>div]:w-auto max-lg:[&>div:first-child>div:first-child]:hidden"
        actions={
          <Button
            variant="outline"
            size="touch"
            className="border-input aria-pressed:bg-card"
            aria-pressed={guided}
            onClick={() => setGuided(!guided)}
          >
            <Lightbulb aria-hidden className="text-accent-brand" />
            {guided ? 'Hide tour tips' : 'Take the tour'}
          </Button>
        }
      />
      <nav aria-label="Demo steps" className="mb-5 border-y border-border-default py-2">
        <ol className="grid grid-cols-4 gap-1 sm:flex sm:flex-wrap sm:items-center sm:gap-3">
          {steps.map(({ label }, index) => {
            const completed = index < step;
            const active = index === step;
            const content = (
              <>
                <span
                  aria-hidden
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-full font-mono text-xs font-semibold',
                    active
                      ? 'bg-primary text-primary-foreground'
                      : completed
                        ? 'bg-success/10 text-success'
                        : 'border border-border-strong'
                  )}
                >
                  {completed ? <Check size={14} /> : index + 1}
                </span>
                {label}
              </>
            );
            return (
              <li key={label} aria-current={active ? 'step' : undefined}>
                {completed ? (
                  <button
                    type="button"
                    onClick={() => onStep(index)}
                    className="flex min-h-11 items-center gap-2 rounded-full px-3 text-sm max-sm:w-full max-sm:flex-col max-sm:gap-1 max-sm:px-0 max-sm:text-xs font-semibold hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring active:bg-card"
                  >
                    {content}
                  </button>
                ) : (
                  <span
                    className={cn(
                      'flex min-h-11 items-center gap-2 rounded-full px-3 text-sm max-sm:w-full max-sm:flex-col max-sm:gap-1 max-sm:px-0 max-sm:text-xs',
                      active ? 'font-semibold sm:bg-card sm:shadow-xs' : 'text-text-muted'
                    )}
                  >
                    {content}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:gap-6">
        <SectionCard
          eyebrow={`Step ${step + 1} of ${steps.length}`}
          title={
            <span ref={heading} tabIndex={-1} className="block text-2xl outline-none">
              {current.title}
            </span>
          }
          className="sm:p-6"
        >
          <p className="-mt-2 mb-5 text-sm leading-relaxed">{current.description}</p>
          {guided && (
            <p
              role="status"
              className="mb-4 flex gap-2 border-l-2 border-accent-brand bg-surface-page p-3 text-sm leading-relaxed text-text-body"
            >
              <Lightbulb aria-hidden className="mt-0.5 size-4 shrink-0 text-accent-brand" />
              {current.tip}
            </p>
          )}
          {children}
        </SectionCard>
        <SectionCard
          title={summaryTitle}
          className="sm:p-6"
          actions={finished && <StatusPill status="Complete" />}
        >
          {summary}
          <div className="mt-3 space-y-3 border-t border-border-default pt-5">
            {finished ? (
              <>
                <Link href="/demo" className={cn(buttonVariants({ size: 'touch' }), 'w-full')}>
                  <ListRestart aria-hidden /> Try another demo
                </Link>
                {vertical === 'university' ? (
                  <p className="text-sm leading-relaxed">
                    This sample statement is for the demo only. No fees are due.
                  </p>
                ) : vertical === 'agency' ? (
                  <p className="text-sm leading-relaxed">
                    Contact your workspace admin for an agency invitation.
                  </p>
                ) : (
                  <a
                    href={`/login/register?vertical=${vertical}`}
                    className={cn(
                      buttonVariants({ variant: 'outline', size: 'touch' }),
                      'w-full border-input'
                    )}
                  >
                    {verticalCopy[vertical].setup} <ArrowRight aria-hidden />
                  </a>
                )}
              </>
            ) : (
              <>
                <Button
                  size="touch"
                  className="w-full"
                  disabled={!!blocked}
                  aria-describedby={blocked ? 'demo-blocked' : undefined}
                  onClick={() => onStep(step + 1)}
                >
                  {current.action} <ArrowRight aria-hidden />
                </Button>
                {blocked && (
                  <p id="demo-blocked" className="text-sm leading-relaxed">
                    {blocked}
                  </p>
                )}
              </>
            )}
            {step > 0 && (
              <Button
                size="touch"
                variant="ghost"
                className="w-full"
                onClick={() => onStep(step - 1)}
              >
                <ArrowLeft aria-hidden /> Previous step
              </Button>
            )}
          </div>
        </SectionCard>
      </div>
    </>
  );
}
