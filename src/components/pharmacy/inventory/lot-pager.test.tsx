import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { LotPager } from './lot-pager';

afterEach(cleanup);
const hrefFor = (page: number) => `/pharmacy/inventory?branch=b1&page=${page}`;

describe('LotPager', () => {
  it('renders nothing for a single page', () => {
    const { container } = render(
      <LotPager label="Lots" page={1} pageCount={1} total={12} hrefFor={hrefFor} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('on the first page offers Next only', () => {
    render(<LotPager label="Lots" page={1} pageCount={520} total={25_998} hrefFor={hrefFor} />);
    const nav = screen.getByRole('navigation', { name: 'Lots' });
    expect(nav).toHaveTextContent('Page 1 of 520 · 25,998 lots');
    expect(screen.getByRole('link', { name: 'Next' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory?branch=b1&page=2'
    );
    expect(screen.queryByRole('link', { name: 'Previous' })).not.toBeInTheDocument();
    expect(screen.getByText('Previous')).toHaveAttribute('aria-disabled', 'true');
  });

  it('in the middle links both ways', () => {
    render(<LotPager label="Lots" page={3} pageCount={5} total={250} hrefFor={hrefFor} />);
    expect(screen.getByRole('link', { name: 'Previous' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory?branch=b1&page=2'
    );
    expect(screen.getByRole('link', { name: 'Next' })).toHaveAttribute(
      'href',
      '/pharmacy/inventory?branch=b1&page=4'
    );
  });

  it('on the last page offers Previous only', () => {
    render(<LotPager label="Lots" page={5} pageCount={5} total={250} hrefFor={hrefFor} />);
    expect(screen.queryByRole('link', { name: 'Next' })).not.toBeInTheDocument();
    expect(screen.getByText('Next')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('link', { name: 'Previous' })).toBeVisible();
  });
});
