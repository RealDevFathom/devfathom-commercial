import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { NoAccessCard } from '@/components/pharmacy/no-access-card';
import { navigation } from '@/components/layout/sidebar';
import { pharmacyReportsMenuName } from '@/lib/pharmacy/plain-language';
import PharmacyReportsLoading from './reports/loading';

afterEach(cleanup);

describe('screen names agree between the menu, the loading screen and the page (QA pack 12)', () => {
  it('uses the menu name for the reports loading screen', () => {
    const menuName = navigation.find((item) => item.href === '/pharmacy/reports')?.label;
    expect(menuName).toBe(pharmacyReportsMenuName);
    render(<PharmacyReportsLoading />);
    expect(screen.getByRole('heading', { level: 1, name: menuName })).toBeInTheDocument();
  });

  it('gives the prepaid tiers page a title', () => {
    const source = readFileSync(join(__dirname, 'loyalty/prepaid/page.tsx'), 'utf8');
    expect(source).toMatch(/export const metadata[^=]*=\s*\{\s*title: 'Prepaid tiers/);
  });
});

describe('the shared "not open to your role" card (QA pack 12)', () => {
  it('says what it is, who to ask and offers one way back, with no retry', () => {
    render(<NoAccessCard what="Khata (who owes what)" />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You do not have access to Khata (who owes what). To get it, ask the owner.'
    );
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '/dashboard');
    expect(links[0]).toHaveClass('h-11');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('names someone else to ask when asked to', () => {
    render(<NoAccessCard what="Branch assignments" whoToAsk="a workspace administrator" />);
    expect(screen.getByRole('alert')).toHaveTextContent('ask a workspace administrator');
  });
});
