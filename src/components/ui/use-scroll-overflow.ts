'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/** Add a keyboard stop only while the region can actually scroll.
 * Observe the content as well as its container, including a replaced route or table.
 */
export function useScrollOverflow<T extends HTMLElement>(axis: 'horizontal' | 'vertical') {
  const [overflowing, setOverflowing] = useState(false);
  const cleanup = useRef<(() => void) | null>(null);
  const ref = useCallback(
    (element: T | null) => {
      cleanup.current?.();
      cleanup.current = null;
      if (!element) return;
      // One pixel of slack: sub-pixel layout can report a width a fraction over.
      const measure = () =>
        setOverflowing(
          axis === 'horizontal'
            ? element.scrollWidth > element.clientWidth + 1
            : element.scrollHeight > element.clientHeight + 1
        );
      measure();
      const resize =
        typeof ResizeObserver === 'undefined'
          ? null
          : new ResizeObserver(() => {
              measure();
            });
      resize?.observe(element);
      const observeChildren = () => {
        for (const child of element.children) resize?.observe(child);
      };
      observeChildren();
      const mutation =
        typeof MutationObserver === 'undefined'
          ? null
          : new MutationObserver(() => {
              observeChildren();
              measure();
            });
      // The workspace canvas replaces its page wrapper on navigation. ResizeObserver
      // already covers resizes within the page, so avoid watching the entire app subtree.
      mutation?.observe(
        element,
        axis === 'vertical'
          ? { childList: true }
          : { childList: true, subtree: true, characterData: true }
      );
      cleanup.current = () => {
        resize?.disconnect();
        mutation?.disconnect();
      };
    },
    [axis]
  );
  useEffect(() => () => cleanup.current?.(), []);
  return [ref, overflowing] as const;
}
