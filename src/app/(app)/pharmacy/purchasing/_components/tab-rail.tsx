'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';

function revealTabs(rail: HTMLElement, focused?: HTMLAnchorElement) {
  const current = rail.querySelector<HTMLAnchorElement>('[aria-current="page"]');
  const tab = focused ?? current;
  if (!tab) return;

  // Rectangles rather than offsets, so the same arithmetic holds right-to-left.
  const railBox = rail.getBoundingClientRect();
  let { left, right } = tab.getBoundingClientRect();
  if (focused && current && focused !== current) {
    const currentBox = current.getBoundingClientRect();
    const start = Math.min(left, currentBox.left);
    const end = Math.max(right, currentBox.right);
    // Keep both visible when they fit; otherwise the keyboard target takes priority.
    if (end - start <= railBox.width) {
      left = start;
      right = end;
    }
  }

  if (left < railBox.left) rail.scrollLeft += left - railBox.left;
  else if (right > railBox.right) rail.scrollLeft += right - railBox.right;
}

/** Keep the current link in view on mount and resize without moving the page or focus. */
export function TabRail({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const rail = ref.current;
    if (!rail) return;

    const reveal = () => {
      const focused = rail.ownerDocument.activeElement;
      revealTabs(
        rail,
        focused instanceof HTMLAnchorElement && rail.contains(focused) ? focused : undefined
      );
    };
    reveal();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(rail);
    // The tab list can change width independently of its viewport, e.g. as fonts load.
    if (rail.firstElementChild) observer.observe(rail.firstElementChild);
    return () => observer.disconnect();
  }, []);

  return (
    <nav
      ref={ref}
      aria-label={label}
      className="-mx-1 overflow-x-auto"
      onFocus={({ currentTarget, target }) => {
        if (target instanceof HTMLAnchorElement && target.matches(':focus-visible')) {
          revealTabs(currentTarget, target);
        }
      }}
      onBlur={({ currentTarget, relatedTarget }) => {
        if (!currentTarget.contains(relatedTarget)) revealTabs(currentTarget);
      }}
    >
      {children}
    </nav>
  );
}
