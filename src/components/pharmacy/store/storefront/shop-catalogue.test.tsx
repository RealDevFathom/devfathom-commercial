import { fireEvent, render, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { ShopCatalogue, type ShopCatalogueProps } from './shop-catalogue';

const otc = {
  medicineId: 'private-medicine-id',
  packLevelId: 'box',
  productName: 'Example tablets',
  brandName: 'Example brand',
  presentation: 'Tablets 100mg',
  packLabel: 'Box',
  unitsPerPack: 10,
  unitPriceMinor: 12345,
  availablePacks: 2,
  family: 'PHARMACEUTICAL',
  prescriptionNeeded: false,
};
const rx = {
  ...otc,
  medicineId: 'other-medicine-id',
  packLevelId: 'strip',
  productName: 'Prescription tablets',
  packLabel: 'Strip',
  unitPriceMinor: 3000,
  availablePacks: 1,
  prescriptionNeeded: true,
};
const shop: ShopCatalogueProps = {
  name: 'Example pharmacy',
  currency: 'PKR',
  basePath: '/shop/example',
  branches: [
    { id: 'north', name: 'North' },
    { id: 'south', name: 'South' },
  ],
  branchId: 'north',
  families: [{ value: 'PHARMACEUTICAL', label: 'Medicines' }],
  search: '',
  family: '',
  pack: '',
  page: 1,
  items: [otc, rx],
  hasMore: false,
  preview: false,
};

it('renders a browser GET form and navigable product links without exposing medicine IDs or checkout fields', () => {
  const html = renderToStaticMarkup(<ShopCatalogue {...shop} />);
  expect(html).toContain('href="/shop/example?branch=north&amp;pack=box"');
  expect(html).toContain('1 pack available');
  expect(html).toContain('PKR 123.45');
  expect(html).toContain('Prescription needed');
  expect(html).toContain('Checkout closed');
  expect(html).not.toMatch(/medicine-id|settings|type="file"|\/api\/|type="tel"/);
});

it('keeps branch, filters and page through detail and back, and clears without changing branches', () => {
  const filtered = {
    ...shop,
    branchId: 'south',
    search: 'A & B',
    family: otc.family,
    page: 2,
    hasMore: true,
  };
  const view = render(<ShopCatalogue {...filtered} />);
  const form = screen.getByRole('search') as HTMLFormElement;
  expect(form.method).toBe('get');
  expect(form).toHaveAttribute('action', shop.basePath);
  expect(Array.from(new FormData(form))).toEqual([
    ['branch', 'south'],
    ['family', otc.family],
    ['q', 'A & B'],
  ]);
  const results = '/shop/example?branch=south&q=A+%26+B&family=PHARMACEUTICAL';
  const link = (name: string) => screen.getByRole('link', { name });
  expect(link('Previous')).toHaveAttribute('href', results);
  expect(link('Next')).toHaveAttribute('href', results + '&page=3');
  expect(link('Clear')).toHaveAttribute('href', '/shop/example?branch=south');
  expect(link(rx.productName)).toHaveAttribute('href', results + '&page=2&pack=strip');

  view.rerender(<ShopCatalogue {...filtered} items={[rx]} pack={rx.packLevelId} />);
  expect(link('Back to results')).toHaveAttribute('href', results + '&page=2');
  expect(screen.getByText('Estimated price per pack')).toBeVisible();
  expect(screen.getByText('Units per pack')).toBeVisible();
  expect(screen.getByText(/pharmacist must approve/i)).toBeVisible();
  expect(screen.queryByRole('navigation')).toBeNull();
});

it('keeps owner browsing inside preview and distinguishes an empty branch from an empty search', () => {
  const preview = { ...shop, preview: true, basePath: '/pharmacy/settings/online-store/preview' };
  const view = render(<ShopCatalogue {...preview} />);
  expect(screen.getByText('Owner preview')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Back to settings' })).toHaveAttribute(
    'href',
    '/pharmacy/settings/online-store'
  );
  expect(screen.getByRole('link', { name: otc.productName })).toHaveAttribute(
    'href',
    preview.basePath + '?branch=north&pack=box'
  );
  view.rerender(<ShopCatalogue {...shop} items={[]} />);
  expect(screen.getByRole('status')).toHaveTextContent('Check back later');
  view.rerender(<ShopCatalogue {...shop} items={[]} search="missing" />);
  expect(screen.getByRole('status')).toHaveTextContent('Try another search');
});

it('prices a mixed basket across results, caps quantities and removes whole lines', async () => {
  const view = render(<ShopCatalogue {...shop} items={[otc]} />);
  const button = (name: RegExp) => screen.getByRole('button', { name });
  fireEvent.click(button(/Add to basket · Example/));
  fireEvent.click(button(/Increase Example/));
  expect(button(/Increase Example/)).toBeDisabled();
  expect(screen.getByText('Changing branches clears your basket.')).toBeVisible();
  view.rerender(<ShopCatalogue {...shop} items={[rx]} search="prescription" />);
  fireEvent.click(button(/Add to basket · Prescription/));
  expect(button(/Increase Prescription/)).toBeDisabled();
  fireEvent.click(button(/Basket \(3\)/));
  const basket = within(await screen.findByRole('dialog', { name: 'Your basket' }));
  expect(basket.getByText('PKR 246.90')).toBeVisible();
  expect(basket.getByText('PKR 276.90')).toBeVisible();
  expect(basket.getByText(/pharmacist must approve/i)).toBeVisible();
  expect(basket.getByText('Checkout closed')).toBeVisible();
  fireEvent.click(basket.getByRole('button', { name: /Decrease Example/ }));
  expect(basket.getByText('PKR 153.45')).toBeVisible();
  fireEvent.click(basket.getByRole('button', { name: /Remove Prescription/ }));
  expect(basket.queryByText('Prescription needed')).toBeNull();
  fireEvent.click(basket.getByRole('button', { name: /Remove Example/ }));
  expect(basket.getByRole('status')).toHaveTextContent('Your basket is empty');
});

it('updates a selected pack when another result shows a new price, lower stock or prescription requirement', async () => {
  const view = render(<ShopCatalogue {...shop} />);
  fireEvent.click(screen.getByRole('button', { name: /Add to basket · Example/ }));
  fireEvent.click(screen.getByRole('button', { name: /Increase Example/ }));
  view.rerender(
    <ShopCatalogue
      {...shop}
      pack={otc.packLevelId}
      items={[{ ...otc, unitPriceMinor: 6500, availablePacks: 1, prescriptionNeeded: true }]}
    />
  );
  expect(screen.getByRole('button', { name: /Increase Example/ })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Basket (1)' }));
  const basket = within(await screen.findByRole('dialog'));
  expect(basket.getByText('PKR 65.00 per pack', { exact: false })).toBeVisible();
  expect(basket.getByText('Prescription needed')).toBeVisible();
});
