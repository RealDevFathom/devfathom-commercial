import { render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Storefront } from './storefront';

const shop = { organizationId: 'fixture-a', enabled: true };
const item = {
  medicineId: 'private-medicine-id',
  packLevelId: 'private-pack-id',
  productName: 'Example tablets',
  presentation: 'Tablets',
  packLabel: 'Box',
  unitsPerPack: 12,
  availablePacks: 3,
  unitPriceMinor: 123456,
};
const catalogue = {
  state: 'ready',
  organizationId: shop.organizationId,
  items: [item],
  currency: 'PKR',
} as const;
const props = { shop, organizationId: shop.organizationId, catalogue };

describe('Storefront direct entry', () => {
  it('clears a stale catalogue and referral when switching shops or disabling access', () => {
    const view = render(<Storefront {...props} />);
    expect(screen.getByText(item.productName)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open My pharmacy' })).toBeVisible();

    const other = { organizationId: 'fixture-b', enabled: true };
    view.rerender(<Storefront {...props} shop={other} organizationId={other.organizationId} />);
    expect(screen.queryByText(item.productName)).toBeNull();
    expect(screen.queryByText('PKR 1,234.56')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('This shop is unavailable.');

    // The domain preview in #2945 stops at HTTPS pending with public access off.
    view.rerender(<Storefront {...props} shop={{ ...shop, enabled: false }} />);
    expect(screen.getByRole('status')).toHaveTextContent('This shop is unavailable.');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText(item.productName)).toBeNull();
  });

  it.each([null, { ...shop, enabled: false }, { ...shop, organizationId: 'fixture-b' }])(
    'withholds even a preloaded catalogue and portal link for %j',
    (identity) => {
      const html = renderToStaticMarkup(<Storefront {...props} shop={identity} />);
      expect(html).toContain('This shop is unavailable.');
      expect(html).not.toMatch(/Example|PKR|href|delivery|fixture-/i);
    }
  );

  it('shows the quoted pack and only refers to the authenticated portal', () => {
    const html = renderToStaticMarkup(<Storefront {...props} />);
    expect(html).toContain('Example tablets');
    expect(html).toContain('PKR 1,234.56');
    expect(html).toContain('>12</dd>');
    expect(html).toContain('>3</dd>');
    expect(html).toContain('Cash on delivery');
    expect(html).toContain('Checkout closed');
    expect(html).toContain('does not reserve stock');
    expect(html).toContain(
      'You cannot order prescription or controlled medicines here. For a separate prescription review, sign in to My pharmacy.'
    );
    expect(html.match(/href="[^"]+"/g)).toEqual(['href="/my-pharmacy"']);
    expect(html).not.toMatch(
      /private-|fixture-|<form|<button|<input|online payment|pay now|pickup|runner|\/api\//i
    );
  });

  it('distinguishes unknowns from known zero prices and counts', () => {
    const items = [
      { ...item, unitsPerPack: null, availablePacks: null, unitPriceMinor: null },
      { ...item, packLevelId: 'second', availablePacks: 0, unitPriceMinor: 0 },
    ];
    const html = renderToStaticMarkup(
      <Storefront {...props} catalogue={{ ...catalogue, items }} />
    );
    expect(html.match(/Unknown/g)).toHaveLength(3);
    expect(html).toContain('PKR 0.00');
    expect(html).toContain('>0</dd>');
  });

  it('never assumes a currency', () => {
    const html = renderToStaticMarkup(
      <Storefront {...props} catalogue={{ ...catalogue, currency: null }} />
    );
    expect(html).toContain('Unknown');
    expect(html).not.toContain('PKR');
  });

  it.each([
    [{ state: 'loading' }, 'Loading medicines'],
    [{ state: 'error' }, 'could not load'],
    [{ ...catalogue, items: [] }, 'No medicines'],
  ] as const)('explains %j', (result, message) => {
    const html = renderToStaticMarkup(<Storefront {...props} catalogue={result} />);
    expect(html).toContain(message);
    expect(html).not.toContain(item.productName);
  });
});
