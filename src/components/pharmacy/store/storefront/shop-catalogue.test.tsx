import { fireEvent, render, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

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
  presentation: 'Tablets 50mg',
  unitsPerPack: 5,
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
  revision: 3,
};

it('renders a browser GET form and navigable product links without exposing medicine IDs or checkout fields', () => {
  const html = renderToStaticMarkup(<ShopCatalogue {...shop} />);
  expect(html).toContain('href="/shop/example?branch=north&amp;pack=box"');
  expect(html).toContain('1 pack available');
  expect(html).toContain('PKR 123.45');
  expect(html).toContain('Prescription needed');
  expect(html).toContain('My orders');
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
  expect(basket.getByRole('button', { name: 'Checkout' })).toBeEnabled();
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

afterEach(() => vi.unstubAllGlobals());

const signedIn = { signedIn: true, orders: [] };
const order = {
  id: 'order-1',
  createdAt: '2026-11-20T00:00:00Z',
  status: 'PENDING',
  totalMinor: otc.unitPriceMinor,
  prescriptionNeeded: false,
  fulfillment: 'COLLECT',
};

async function openCheckout(mixed = false) {
  render(<ShopCatalogue {...shop} />);
  fireEvent.click(screen.getByRole('button', { name: /Add to basket · Example/ }));
  if (mixed) fireEvent.click(screen.getByRole('button', { name: /Add to basket · Prescription/ }));
  fireEvent.click(screen.getByRole('button', { name: /Basket \(/ }));
  const drawer = within(await screen.findByRole('dialog'));
  fireEvent.click(drawer.getByRole('button', { name: 'Checkout' }));
  return drawer;
}

it('keeps preview browse-only even with packs in the basket', async () => {
  const api = vi.fn();
  vi.stubGlobal('fetch', api);
  render(<ShopCatalogue {...shop} preview />);
  expect(screen.queryByRole('button', { name: 'My orders' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Add to basket · Example/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Basket (1)' }));
  const drawer = within(await screen.findByRole('dialog'));
  expect(drawer.getByText(/unavailable in owner preview/)).toBeVisible();
  expect(drawer.queryByRole('button', { name: 'Checkout' })).toBeNull();
  expect(api).not.toHaveBeenCalled();
});

it('verifies the phone, preserves a failed code entry and sends a pickup proposal without private catalogue keys', async () => {
  const api = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ signedIn: false }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ error: 'Invalid code.' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json(signedIn))
    .mockResolvedValueOnce(Response.json({ order }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', api);
  const drawer = await openCheckout();
  const phone = '03001234567';
  fireEvent.change(await drawer.findByLabelText('Phone number'), { target: { value: phone } });
  fireEvent.click(drawer.getByRole('button', { name: 'Send code' }));
  const code = await drawer.findByLabelText('Verification code');
  expect(code).toHaveValue('');
  fireEvent.change(code, { target: { value: '123456' } });
  fireEvent.change(drawer.getByLabelText('Full name'), { target: { value: 'Test shopper' } });
  fireEvent.click(drawer.getByRole('button', { name: 'Verify and sign in' }));
  expect(await drawer.findByRole('alert')).toHaveTextContent('Invalid code.');
  expect(code).toHaveValue('123456');
  fireEvent.change(code, { target: { value: '000123' } });
  fireEvent.click(drawer.getByRole('button', { name: 'Verify and sign in' }));
  const place = await drawer.findByRole('button', { name: 'Place order' });
  expect(drawer.queryByLabelText('Prescription photo')).toBeNull();
  expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({
    action: 'start',
    shopKey: 'example',
    branchId: 'north',
    phone,
  });
  expect(JSON.parse(String(api.mock.calls[3][1]?.body))).toEqual({
    action: 'verify',
    shopKey: 'example',
    branchId: 'north',
    phone,
    otp: '000123',
    displayName: 'Test shopper',
  });
  fireEvent.click(place);
  expect(await drawer.findByText('Order submitted')).toBeVisible();
  expect(drawer.getByText('Waiting for pharmacy')).toBeVisible();
  const [url, init] = api.mock.calls[5];
  expect(url).toBe('/api/pharmacy/shop/checkout?shopKey=example&branchId=north');
  const data = init?.body as FormData;
  expect(data.has('prescription')).toBe(false);
  expect(JSON.parse(String(data.get('order')))).toEqual({
    shopKey: 'example',
    branchId: 'north',
    revision: 3,
    fulfillment: 'COLLECT',
    clientRequestKey: expect.stringMatching(/^[a-f0-9-]{36}$/),
    lines: [{ packLevelId: 'box', quantity: 1, unitsPerPack: 10, unitPriceMinor: 12345 }],
  });
  expect(screen.getByText('Basket (0)')).toBeInTheDocument();
  fireEvent.click(drawer.getByRole('button', { name: 'Sign out' }));
  expect(await drawer.findByText('Your basket')).toBeVisible();
  expect(drawer.queryByText('Order order-1')).toBeNull();
  expect(JSON.parse(String(api.mock.calls[6][1]?.body))).toMatchObject({ action: 'signOut' });
});

it('requires a bounded prescription for a mixed order and retries delivery with the original key, quote and photo', async () => {
  const api = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(signedIn))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(
      Response.json({
        order: { ...order, prescriptionNeeded: true, fulfillment: 'DELIVER', totalMinor: 15345 },
      })
    );
  vi.stubGlobal('fetch', api);
  const drawer = await openCheckout(true);
  const place = await drawer.findByRole('button', { name: 'Place order' });
  const form = place.closest('form')!;
  expect(drawer.getByText('Tablets 100mg · Box · 10 units per pack')).toBeVisible();
  expect(drawer.getByText('Tablets 50mg · Strip · 5 units per pack')).toBeVisible();
  expect(
    drawer.getByText('Prescription tablets · Tablets 50mg · Strip · 5 units per pack')
  ).toBeVisible();
  fireEvent.click(drawer.getByRole('radio', { name: /Delivery/ }));
  expect(drawer.getByLabelText('Delivery address')).toBeRequired();
  fireEvent.change(drawer.getByLabelText('Delivery address'), { target: { value: '4 Test Road' } });
  fireEvent.change(drawer.getByLabelText('City'), { target: { value: 'Lahore' } });
  fireEvent.change(drawer.getByLabelText(/Delivery instructions/), {
    target: { value: 'Call first' },
  });
  const photo = drawer.getByLabelText('Prescription photo');
  expect(photo).toBeRequired();
  fireEvent.submit(form);
  expect(drawer.getByRole('alert')).toHaveTextContent(/Choose a JPEG/);
  const large = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' });
  fireEvent.change(photo, { target: { files: [large] } });
  expect(drawer.getByText(/Choose a smaller photo/)).toBeVisible();
  expect(api).toHaveBeenCalledTimes(1);
  const file = new File(['fixture'], 'rx.png', { type: 'image/png' });
  fireEvent.change(photo, { target: { files: [file] } });
  fireEvent.submit(form);
  expect(await drawer.findByRole('alert')).toHaveTextContent(/Could not confirm/);
  fireEvent.submit(form);
  expect(await drawer.findByText('Waiting for pharmacist')).toBeVisible();
  const bodies = api.mock.calls.slice(1).map(([, init]) => init!.body as FormData);
  expect(bodies).toHaveLength(2);
  expect(bodies[0].get('order')).toBe(bodies[1].get('order'));
  expect(bodies[1].get('prescription')).toBe(file);
  expect(JSON.parse(String(bodies[1].get('order')))).toMatchObject({
    fulfillment: 'DELIVER',
    addressLine: '4 Test Road',
    city: 'Lahore',
    deliveryInstructions: 'Call first',
    lines: [{ packLevelId: 'box' }, { packLevelId: 'strip' }],
  });
});

it('tracks the current branch on demand, refreshes statuses and clears private information on expiry', async () => {
  const api = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ signedIn: true, orders: [order] }))
    .mockResolvedValueOnce(
      Response.json({ signedIn: true, orders: [{ ...order, status: 'READY_FOR_COLLECTION' }] })
    )
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', api);
  render(<ShopCatalogue {...shop} branchId="south" />);
  expect(api).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'My orders' }));
  const drawer = within(await screen.findByRole('dialog'));
  expect(await drawer.findByText('Waiting for pharmacy')).toBeVisible();
  expect(JSON.parse(String(api.mock.calls[0][1]?.body))).toEqual({
    action: 'status',
    shopKey: 'example',
    branchId: 'south',
  });
  fireEvent.click(drawer.getByRole('button', { name: 'Refresh status' }));
  expect(await drawer.findByText('Ready for pickup')).toBeVisible();
  fireEvent.click(drawer.getByRole('button', { name: 'Refresh status' }));
  expect(await drawer.findByLabelText('Phone number')).toBeVisible();
  expect(drawer.queryByText('Order order-1')).toBeNull();
});
