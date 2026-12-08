import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RefundReviewLink } from './refund-review-link';

const access = vi.hoisted(() => ({ use: vi.fn() }));
vi.mock('./use-refund-review-access', () => ({ useRefundReviewAccess: access.use }));

beforeEach(() => vi.resetAllMocks());

describe('the Accounts link to refunds waiting for a person', () => {
  it('is drawn for a person the server lets in, with the number waiting', () => {
    access.use.mockReturnValue({
      state: 'allowed',
      reached: [{ branch: { id: 'b1', name: 'Main' }, status: 'ready', rows: [{}, {}] }],
    });
    render(
      <ul>
        <RefundReviewLink />
      </ul>
    );
    expect(screen.getByRole('link', { name: /Refunds waiting for a person/ })).toHaveAttribute(
      'href',
      '/pharmacy/accounts/refund-reviews'
    );
    expect(screen.getByText('2 refunds need a manager before closing.')).toBeVisible();
  });

  it('never reads a branch that failed to load as nothing waiting', () => {
    access.use.mockReturnValue({
      state: 'allowed',
      reached: [
        {
          branch: { id: 'b1', name: 'Main' },
          status: 'failed',
          retrying: false,
          retry: vi.fn(),
        },
      ],
    });
    render(
      <ul>
        <RefundReviewLink />
      </ul>
    );
    expect(screen.getByText('Some branches could not be loaded.')).toBeVisible();
    expect(screen.queryByText('No refunds are waiting.')).toBeNull();
  });

  it.each(['loading', 'denied', 'error'])('is not drawn while %s', (state) => {
    access.use.mockReturnValue({ state });
    const { container } = render(
      <ul>
        <RefundReviewLink />
      </ul>
    );
    expect(container.querySelector('a')).toBeNull();
  });
});
