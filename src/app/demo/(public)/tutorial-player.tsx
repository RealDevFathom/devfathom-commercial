'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CirclePlay,
  Download,
  ListOrdered,
  Maximize,
  Pause,
  Play,
  Minimize,
  MousePointerClick,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Eyebrow } from '@/components/ui/eyebrow';
import { demos } from '@/lib/demo/public-demos';
import { mediaPath, timestamp, tutorialPath, type Tutorial } from '@/lib/demo/tutorials';
import { cn } from '@/lib/utils';
import { GuidedScreen } from './guided-screen';

export function TutorialPlayer({
  tour,
  next,
  video,
}: {
  tour: Tutorial;
  next?: Tutorial;
  video: boolean;
}) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [fit, setFit] = useState(true);
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1280px) and (min-height: 740px)');
    const adapt = () => setFit(desktop.matches);
    adapt();
    desktop.addEventListener('change', adapt);
    return () => desktop.removeEventListener('change', adapt);
  }, []);
  const [expanded, setExpanded] = useState(false);
  const player = useRef<HTMLVideoElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const { steps, vertical } = tour;
  const current = steps[index];
  const finished = index === steps.length - 1;
  const media = mediaPath(tour);

  useEffect(() => {
    if (!playing || finished) return;
    const delay = (steps[index + 1].start - current.start) * 1000;
    const pause = () => setPlaying(false);
    const timer = window.setTimeout(() => {
      setIndex(index + 1);
      if (index + 2 === steps.length) pause();
    }, delay);
    document.addEventListener('visibilitychange', pause);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', pause);
    };
  }, [playing, finished, index, current.start, steps]);

  useEffect(() => {
    const restore = () => {
      if (!document.fullscreenElement) setExpanded(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        document.querySelector('[role="dialog"]')
      )
        return;
      if (event.key === 'Escape') setExpanded(false);
      if (video) return;
      if (event.key === 'ArrowRight') setIndex((i) => Math.min(steps.length - 1, i + 1));
      if (event.key === 'ArrowLeft') setIndex((i) => Math.max(0, i - 1));
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        setPlaying(false);
        event.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', restore);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', restore);
      if (document.fullscreenElement === document.documentElement) void document.exitFullscreen();
    };
  }, [video, steps.length]);

  useEffect(() => {
    const selected = list.current?.children[index];
    selected?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  function toggleFullScreen() {
    if (expanded) {
      if (document.fullscreenElement) void document.exitFullscreen();
    } else {
      // The in-page expanded view also works on browsers without Fullscreen API support.
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
    setExpanded(!expanded);
  }

  function jump(i: number) {
    setPlaying(false);
    if (player.current) player.current.currentTime = steps[i].start;
    setIndex(i);
  }

  function stepList(transcript: boolean) {
    return steps.map((step, i) => {
      const button = (
        <Button
          variant="ghost"
          size="touch"
          className={cn(
            'h-auto min-h-11 w-full justify-start gap-3 px-2 py-2 text-left text-sm whitespace-normal',
            i === index && 'bg-muted'
          )}
          aria-current={i === index ? 'step' : undefined}
          onClick={() => jump(i)}
        >
          <span className="font-mono text-xs text-text-muted">
            {video ? timestamp(step.start) : String(i + 1).padStart(2, '0')}
          </span>
          <span>
            {step.heading}
            {transcript && (
              <span className="mt-1 block font-normal text-text-muted">{step.instruction}</span>
            )}
          </span>
          {i < index && !video && <Check className="ml-auto text-success" aria-hidden />}
        </Button>
      );
      return <li key={step.start}>{transcript ? <DialogClose render={button} /> : button}</li>;
    });
  }

  const zoomLabel = fit ? 'Zoom in' : 'Fit screen';
  const expandLabel = expanded ? 'Exit full screen' : 'Full screen';
  return (
    <section data-expanded={expanded} className="flex h-full min-h-[520px] flex-col">
      <div className="flex flex-wrap items-center gap-1 border-b border-border-subtle bg-card px-2 py-1 sm:gap-2 sm:px-4">
        <div className="mr-auto min-w-0 max-md:sr-only">
          <Eyebrow>
            {demos[vertical].name}
            {tour.assistant && ' / Ask Fathom example'}
          </Eyebrow>
          <h1 className="truncate text-lg font-semibold tracking-tight">{tour.title}</h1>
        </div>
        <Link
          href={tutorialPath(tour, !video)}
          className={buttonVariants({ variant: 'outline', size: 'touch' })}
        >
          {video ? <MousePointerClick aria-hidden /> : <CirclePlay aria-hidden />}
          {video ? 'Tour' : 'Watch video'}
        </Link>
        <Link
          href={
            tour.id === 'drawer-check' || tour.id === 'day-close'
              ? '/demo/pharmacy?mode=check'
              : `/demo/${vertical}?mode=practice`
          }
          className={buttonVariants({ variant: 'ghost', size: 'touch' })}
        >
          Practice
        </Link>
        <div className="ml-auto flex sm:ml-0">
          <Dialog
            onOpenChange={(open) => {
              if (open) {
                player.current?.pause();
                setPlaying(false);
              }
            }}
          >
            <DialogTrigger
              render={
                <Button variant="ghost" size="touch" className="min-w-11" aria-label="All steps" />
              }
            >
              <ListOrdered aria-hidden />
              <span className="hidden sm:inline">Steps</span>
            </DialogTrigger>
            <DialogContent className="max-h-[85dvh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>{tour.title}</DialogTitle>
              </DialogHeader>
              <ol>{stepList(true)}</ol>
            </DialogContent>
          </Dialog>
          {video ? (
            <a
              href={media + '/tutorial.mp4'}
              download={vertical + '-' + tour.id + '.mp4'}
              aria-label="Download video"
              title="Download video"
              className={buttonVariants({ variant: 'ghost', size: 'touch', className: 'min-w-11' })}
            >
              <Download aria-hidden />
            </a>
          ) : (
            <Button
              variant="ghost"
              size="touch"
              className="min-w-11"
              onClick={() => setFit(!fit)}
              aria-label={zoomLabel}
              title={zoomLabel}
            >
              {fit ? <ZoomIn aria-hidden /> : <ZoomOut aria-hidden />}
              <span className="hidden lg:inline">{zoomLabel}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="touch"
            className="min-w-11"
            onClick={toggleFullScreen}
            aria-label={expandLabel}
            title={expandLabel}
          >
            {expanded ? <Minimize aria-hidden /> : <Maximize aria-hidden />}
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
        {video ? (
          <video
            ref={player}
            aria-label={tour.title}
            className="min-h-0 min-w-0 flex-1 bg-surface-sunken"
            controls
            playsInline
            autoPlay
            muted
            poster={media + '/1.webp'}
            src={media + '/tutorial.mp4'}
            onTimeUpdate={(event) => {
              const time = event.currentTarget.currentTime;
              setIndex(
                Math.max(
                  0,
                  steps.findLastIndex((s) => s.start <= time)
                )
              );
            }}
          >
            <track kind="captions" src={media + '/tutorial.vtt'} srcLang="en" label="English" />
          </video>
        ) : (
          <GuidedScreen tour={tour} index={index} fit={fit} advance={() => jump(index + 1)} />
        )}
        <div className="flex shrink-0 flex-col gap-3 border-t border-border-subtle bg-card p-4 sm:px-6 xl:w-[330px] xl:gap-5 xl:border-t-0 xl:border-l xl:py-6">
          <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div
              className="h-full bg-accent-brand motion-safe:transition-[width] motion-safe:duration-200"
              style={{ width: `${(100 * (index + 1)) / steps.length}%` }}
            />
          </div>
          <div aria-live={video ? 'off' : 'polite'} aria-atomic="true">
            <Eyebrow>
              Step {index + 1} of {steps.length}{' '}
              <span className="md:hidden">
                {' '}
                · {tour.assistant ? 'Ask Fathom example' : demos[vertical].name}
              </span>
            </Eyebrow>
            <h2 className="mt-1 text-xl leading-tight font-semibold tracking-tight sm:text-2xl">
              {current.heading}
            </h2>
            <p id="step-instruction" className="mt-2 text-base leading-snug text-text-body">
              {current.instruction}
            </p>
            {current.prompt && (
              <blockquote className="mt-3 hidden border-l-2 border-accent-brand pl-3 text-sm leading-relaxed text-text-body xl:block">
                “{current.prompt}”
              </blockquote>
            )}
            {!video && !finished && index === 0 && (
              <p className="mt-2 text-sm text-text-muted">
                Tap the outline or choose Next.{' '}
                {tour.assistant ? 'Replies use sample data.' : 'Values fill in automatically.'}
              </p>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="touch"
              className="flex-1"
              disabled={!index}
              onClick={() => jump(index - 1)}
            >
              <ArrowLeft aria-hidden /> Back
            </Button>
            {!video && !finished && (
              <Button
                size="touch"
                variant="outline"
                className="min-w-11"
                aria-label={playing ? 'Pause walkthrough' : 'Play walkthrough'}
                title={playing ? 'Pause walkthrough' : 'Play walkthrough'}
                onClick={() => setPlaying(!playing)}
              >
                {playing ? <Pause aria-hidden /> : <Play aria-hidden />}
              </Button>
            )}
            {finished && tour.id === 'drawer-check' ? (
              <Link
                href="/demo/pharmacy?mode=check"
                className={buttonVariants({ size: 'touch', className: 'flex-1' })}
              >
                Try a cash check <ArrowRight aria-hidden />
              </Link>
            ) : finished ? (
              <Link
                href={next ? tutorialPath(next, video) : '/demo'}
                className={buttonVariants({ size: 'touch', className: 'flex-1' })}
              >
                {next ? 'Next tutorial' : 'All demos'} <ArrowRight aria-hidden />
              </Link>
            ) : (
              <Button size="touch" className="flex-1" onClick={() => jump(index + 1)}>
                Next <ArrowRight aria-hidden />
              </Button>
            )}
          </div>
          <ol
            ref={list}
            aria-label="Tutorial steps"
            className="hidden min-h-0 overflow-y-auto border-t border-border-subtle pt-3 xl:block"
          >
            {stepList(false)}
          </ol>
          <p className="mt-auto hidden text-sm text-text-muted xl:block">
            {finished && next ? 'Up next · ' + next.title : tour.description}
          </p>
        </div>
      </div>
    </section>
  );
}
