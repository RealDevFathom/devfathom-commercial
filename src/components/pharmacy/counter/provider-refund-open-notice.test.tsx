import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CloseRefusalMessage } from './provider-refund-open-notice';

const api = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpc: { pharmacyProviderRefunds: { open: { useQuery: api.open } } },
}));

const refused = new Error('PROVIDER_REFUND_OPEN');

beforeEach(() => vi.resetAllMocks());

describe('a close refused because a refund is not settled', () => {
  it('says so in plain words and links a manager to the review screen for that branch', () => {
    api.open.mockReturnValue({ isPending: false, error: null, data: [] });
    render(<CloseRefusalMessage error={refused} branchId="branch 1" />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'A card or wallet refund is not settled yet. A manager must check it and settle it before the shift, day or period closes.'
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('PROVIDER_REFUND_OPEN');
    expect(
      screen.getByRole('link', { name: 'Review refunds waiting for a person' })
    ).toHaveAttribute('href', '/pharmacy/accounts/refund-reviews?branch=branch%201');
  });

  it('tells a person the server refuses to ask a manager, with no link', () => {
    api.open.mockReturnValue({ isPending: false, error: { data: { code: 'FORBIDDEN' } } });
    render(<CloseRefusalMessage error={refused} branchId="b1" />);
    expect(screen.getByText('Ask a manager or owner to review it, then try again.')).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('draws nothing extra while the server is still answering', () => {
    api.open.mockReturnValue({ isPending: true });
    render(<CloseRefusalMessage error={refused} branchId="b1" />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText(/Ask a manager/)).toBeNull();
  });

  it('leaves every other refusal as it was, and asks the server nothing', () => {
    render(<CloseRefusalMessage error={new Error('OPEN_DRAWER')} branchId="b1" />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'A drawer is already open on this counter. Close it before opening another.'
    );
    expect(screen.queryByRole('link')).toBeNull();
    expect(api.open).not.toHaveBeenCalled();
  });
});
