import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { SectionCard } from './section-card';

describe('SectionCard heading level', () => {
  it('defaults the title to h2 so it does not skip under the page h1 (#72)', () => {
    render(<SectionCard title="Delivery capability">body</SectionCard>);
    const heading = screen.getByRole('heading', { name: 'Delivery capability' });
    expect(heading.tagName).toBe('H2');
  });

  it('still renders h3 when a nested card opts in', () => {
    render(
      <SectionCard title="Nested" titleLevel={3}>
        body
      </SectionCard>
    );
    expect(screen.getByRole('heading', { name: 'Nested' }).tagName).toBe('H3');
  });

  it('renders no heading element when there is no title', () => {
    render(<SectionCard>body</SectionCard>);
    expect(screen.queryByRole('heading')).toBeNull();
  });
});

describe('SectionCard header on a phone', () => {
  it('lets the actions wrap below the title below sm and only keep their width from sm up', () => {
    render(
      <SectionCard title="Near-expiry" actions={<button type="button">Act</button>}>
        body
      </SectionCard>
    );
    const actions = screen.getByRole('button', { name: 'Act' }).parentElement!;
    expect(actions).not.toHaveClass('shrink-0');
    expect(actions).toHaveClass('sm:shrink-0');
    const row = actions.parentElement!;
    expect(row).toHaveClass('flex-wrap', 'sm:flex-nowrap');
    // The title block takes the whole first line on a phone, so the actions sit under it.
    expect(row.firstElementChild).toHaveClass('max-sm:basis-full');
  });
});
