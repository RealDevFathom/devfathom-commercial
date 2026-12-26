import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { Table } from './table';
import { useScrollOverflow } from './use-scroll-overflow';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Canvas() {
  const [ref, scrolls] = useScrollOverflow<HTMLElement>('vertical');
  return (
    <main ref={ref} tabIndex={scrolls ? 0 : -1}>
      <div />
    </main>
  );
}

it('keeps the skip target and adds keyboard scrolling only while the canvas overflows', () => {
  let resized = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  render(<Canvas />);
  const main = screen.getByRole('main');
  expect(main.tabIndex).toBe(-1);
  const height = vi.spyOn(main, 'scrollHeight', 'get').mockReturnValue(1200);
  act(() => resized());
  expect(main.tabIndex).toBe(0);
  height.mockReturnValue(0);
  act(() => resized());
  expect(main.tabIndex).toBe(-1);
});

it('makes an overflowing table keyboard scrollable and retains explicit caller preferences', () => {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320);
  const view = render(<Table scrollLabel="Movement ledger" />);
  const container = screen.getByRole('table').parentElement;
  expect(screen.getByRole('region', { name: 'Movement ledger' })).toBe(container);
  expect(container).toHaveAttribute('tabindex', '0');
  view.rerender(<Table containerProps={{ tabIndex: -1, 'aria-label': 'Stock' }} />);
  expect(container).toHaveAttribute('tabindex', '-1');
  expect(container).toHaveAttribute('aria-label', 'Stock');
});
