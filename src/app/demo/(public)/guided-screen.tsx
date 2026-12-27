'use client';

import Image from 'next/image';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { mediaPath, type Tutorial } from '@/lib/demo/tutorials';
import { cn } from '@/lib/utils';

export function GuidedScreen({
  tour,
  index,
  fit,
  advance,
}: {
  tour: Tutorial;
  index: number;
  fit: boolean;
  advance: () => void;
}) {
  const reduced = useReducedMotion();
  const previous = useRef(index);
  const viewport = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const { box, heading } = tour.steps[index];

  // Warm only the next screen. Visitors may spend minutes on a single step.
  useEffect(() => {
    if (!box) return;
    const next = new window.Image();
    next.fetchPriority = 'low';
    next.src = `${mediaPath(tour)}/${index + 2}.webp`;
  }, [box, tour, index]);

  // The captures are 1440 × 900. Keep small controls legible on narrow
  // displays by panning the scrollable screen to the next action.
  useLayoutEffect(() => {
    const frame = viewport.current;
    const image = screen.current;
    if (!frame || !image) return;

    const center = (animate: boolean) => {
      const [x, y, w, h] = box ?? [...tour.resultFocus, 0, 0];
      const scale = image.offsetWidth / 1440;
      // For a field wider than a phone, keep its label and entered value in view.
      const offset = Math.min((w * scale) / 2, frame.clientWidth / 2 - 28);
      frame.scrollTo({
        behavior: animate && !reduced ? 'smooth' : 'instant',
        left: x * scale + offset - frame.clientWidth / 2,
        top: ((y + h / 2) / 900) * image.offsetHeight - frame.clientHeight / 2,
      });
    };
    const moved = index !== previous.current;
    previous.current = index;
    center(moved);
    // Ignore the observer's initial delivery so it does not cancel the pan.
    let initial = true;
    const observer = new ResizeObserver(() => {
      if (!initial) center(false);
      initial = false;
    });
    observer.observe(frame);
    observer.observe(image);
    return () => observer.disconnect();
  }, [box, fit, index, reduced, tour.resultFocus]);

  return (
    <div
      ref={viewport}
      className="min-h-0 flex-1 overflow-auto overscroll-contain bg-surface-sunken [container-type:size]"
    >
      <div
        ref={screen}
        className={cn(
          'relative mx-auto aspect-[8/5]',
          fit
            ? 'top-[max(0px,calc(50cqh-31.25cqw))] w-[min(100cqw,160cqh)]'
            : 'top-[max(0px,calc(50cqh-max(360px,35.9375cqw)))] xl:top-[max(0px,calc(50cqh-max(450px,35.9375cqw)))] w-[max(1152px,115cqw)] xl:w-[max(1440px,115cqw)]'
        )}
      >
        <AnimatePresence initial={false}>
          <m.div
            key={index}
            className="absolute inset-0"
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 1 }}
            transition={{ duration: reduced ? 0 : 0.18 }}
            style={{ pointerEvents: 'none' }}
          >
            <Image
              alt={`${tour.title} — ${heading}`}
              src={`${mediaPath(tour)}/${index + 1}.webp`}
              unoptimized
              loading="eager"
              draggable={false}
              width={1440}
              height={900}
              className="block size-full select-none"
            />
          </m.div>
        </AnimatePresence>
        {box && (
          <button
            type="button"
            className="absolute motion-safe:transition-[left,top,width,height] motion-safe:duration-200 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-control border-[3px] border-accent-brand ring-2 ring-background hover:bg-accent-brand/10 focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-ring"
            style={{
              left: ((box[0] + box[2] / 2) / 1440) * 100 + '%',
              top: ((box[1] + box[3] / 2) / 900) * 100 + '%',
              width: `max(44px, calc(${(box[2] / 1440) * 100}% + 16px))`,
              height: `max(44px, calc(${(box[3] / 900) * 100}% + 16px))`,
            }}
            aria-label={`Continue — ${heading}`}
            aria-describedby="step-instruction"
            onClick={advance}
          />
        )}
      </div>
    </div>
  );
}
