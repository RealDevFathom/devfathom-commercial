import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TabRail } from './tab-rail';

function rect(left: number, width: number) {
  return { left, right: left + width, width, top: 0, bottom: 40, height: 40, x: left, y: 0 };
}

function layOut(boxes: Record<string, ReturnType<typeof rect>>) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const key = this.getAttribute('aria-label') ?? this.textContent ?? '';
    return (boxes[key] ?? rect(0, 0)) as DOMRect;
  });
}

function tabs(current: string) {
  return (
    <TabRail label="Purchasing surfaces">
      <ul>
        {['Overview', 'Suppliers', 'Returns & claims', 'Price lists'].map((label) => (
          <li key={label}>
            <a href={`#${label}`} aria-current={label === current ? 'page' : undefined}>
              {label}
            </a>
          </li>
        ))}
      </ul>
    </TabRail>
  );
}

describe('TabRail (DEV-44)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens with a tab past the rail edge scrolled into view, not reset to the start', () => {
    layOut({ 'Purchasing surfaces': rect(0, 320), 'Price lists': rect(400, 120) });
    render(tabs('Price lists'));
    expect(screen.getByRole('navigation', { name: 'Purchasing surfaces' }).scrollLeft).toBe(200);
  });

  it('leaves the rail where it is when the current tab is already visible', () => {
    layOut({ 'Purchasing surfaces': rect(0, 320), Overview: rect(0, 100) });
    render(tabs('Overview'));
    expect(screen.getByRole('navigation', { name: 'Purchasing surfaces' }).scrollLeft).toBe(0);
  });

  it('reveals the current tab after the rail shrinks without touching a focused form field', () => {
    let resized: ResizeObserverCallback | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resized = callback;
        }
        observe = observe;
        disconnect = disconnect;
      }
    );
    const boxes = { 'Purchasing surfaces': rect(0, 600), 'Price lists': rect(400, 120) };
    layOut(boxes);
    const { unmount } = render(
      <>
        {tabs('Price lists')}
        <input aria-label="Draft reference" defaultValue="Draft-123" />
      </>
    );
    const rail = screen.getByRole('navigation', { name: 'Purchasing surfaces' });
    const field = screen.getByRole('textbox', { name: 'Draft reference' });
    field.focus();
    const route = window.location.href;

    boxes['Purchasing surfaces'] = rect(0, 320);
    resized?.([], {} as ResizeObserver);

    expect(rail.scrollLeft).toBe(200);
    expect(field).toHaveFocus();
    expect(field).toHaveValue('Draft-123');
    expect(window.location.href).toBe(route);
    expect(observe).toHaveBeenCalledWith(rail);
    expect(observe).toHaveBeenCalledWith(screen.getByRole('list'));
    unmount();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('keeps a focused link visible and restores the current link when focus leaves the rail', () => {
    const boxes = {
      'Purchasing surfaces': rect(0, 320),
      Overview: rect(-200, 100),
      'Price lists': rect(200, 120),
    };
    layOut(boxes);
    render(
      <>
        {tabs('Price lists')}
        <button>Next control</button>
      </>
    );
    const rail = screen.getByRole('navigation', { name: 'Purchasing surfaces' });
    rail.scrollLeft = 200;
    const overview = screen.getByRole('link', { name: 'Overview' });
    act(() => overview.focus());

    expect(overview).toHaveFocus();
    expect(rail.scrollLeft).toBe(0);
    expect(screen.getByRole('link', { name: 'Price lists', current: 'page' })).toBeInTheDocument();

    boxes.Overview = rect(0, 100);
    boxes['Price lists'] = rect(400, 120);
    const next = screen.getByRole('button', { name: 'Next control' });
    act(() => next.focus());
    expect(rail.scrollLeft).toBe(200);
    expect(next).toHaveFocus();
  });
});
