import { readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import PharmacyAccountsPage from './page';

// DEV-1073: the link to refunds waiting for a person is drawn only for a person the server lets
// open that screen, so these tests give the answer the server would give.
const refundAccess = vi.hoisted(() => ({ use: vi.fn() }));
vi.mock('./refund-reviews/use-refund-review-access', () => ({
  useRefundReviewAccess: refundAccess.use,
}));
const allowed = {
  state: 'allowed',
  reached: [{ branch: { id: 'b1', name: 'Main' }, rows: [], refetch: vi.fn() }],
};

beforeEach(() => refundAccess.use.mockReturnValue(allowed));

const accountsDir = path.join(process.cwd(), 'src/app/(app)/pharmacy/accounts');

describe('pharmacy accounts index (DEV-502)', () => {
  it('renders an index page instead of a 404', () => {
    render(<PharmacyAccountsPage />);

    expect(screen.getByRole('heading', { level: 1, name: 'Accounts' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Statements' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Profit and loss/ })).toHaveAttribute(
      'href',
      '/pharmacy/accounts/profit-loss'
    );
  });

  it('links every accounts page and nothing that does not exist', () => {
    const pages = readdirSync(accountsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) => existsSync(path.join(accountsDir, entry.name, 'page.tsx')))
      .map((entry) => `/pharmacy/accounts/${entry.name}`)
      .sort();

    render(<PharmacyAccountsPage />);
    const links = screen
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .sort();

    expect(pages.length).toBeGreaterThan(0);
    expect(links).toEqual(pages);
  });

  it('draws no link to refunds waiting for a person for someone the server does not let in', () => {
    refundAccess.use.mockReturnValue({ state: 'denied' });
    render(<PharmacyAccountsPage />);
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(links).not.toContain('/pharmacy/accounts/refund-reviews');
    expect(links).toContain('/pharmacy/accounts/profit-loss');
  });
});
