import { expect, test } from '@playwright/test';

import { resolveRestaurantE2eDatabaseUrl } from '../../scripts/restaurant-e2e-database';
import {
  establishKdsFixture,
  establishTerminalFixture,
  installSeededTerminalCookie,
  restaurantE2eCredentials as fixture,
  terminalBrowserBaseUrl,
} from './restaurant-fixture';

test.use({ locale: 'en-US' });

// Opt-in through RESTAURANT_E2E_SPEC_FILE in the disposable restaurant integrated lane.
test('RS02 refuses invalid POS quantities without changing saved order or kitchen state', async ({
  page,
  request,
  baseURL,
}) => {
  resolveRestaurantE2eDatabaseUrl();
  const origin = terminalBrowserBaseUrl(baseURL);
  await installSeededTerminalCookie(page.context(), fixture.pos, origin);
  await page.goto(new URL('/pos', origin).href);
  await page.getByRole('combobox', { name: 'Operator', exact: true }).click();
  await page.getByRole('option', { name: /^E2E Manager\b/ }).click();
  await page.getByLabel('Operator PIN', { exact: true }).fill(fixture.manager.pin);
  await page.getByRole('button', { name: 'Unlock terminal' }).click();
  await expect(page.getByRole('heading', { name: 'Order pad' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Channel', exact: true }).click();
  await page.getByRole('option', { name: 'Takeaway', exact: true }).click();
  const opening = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/restaurant/orders/open'
  );
  await page.getByRole('button', { name: 'Open order', exact: true }).click();
  const opened = await opening;
  expect(opened.status()).toBe(201);
  const { orderId, orderNumber } = await opened.json();
  await expect(
    page.getByRole('heading', { name: `Order ${orderNumber}`, exact: true })
  ).toBeVisible();

  const reader = await establishTerminalFixture(
    request,
    { ...fixture.caseRegisters[0]!, clientIp: '198.51.100.30' },
    fixture.manager
  );
  const kitchen = await establishKdsFixture(request);
  async function savedOrder() {
    const response = await request.get('/api/restaurant/orders/detail', {
      params: { orderId },
      headers: reader.headers,
    });
    expect(response.status()).toBe(200);
    return response.json();
  }
  const initial = await savedOrder();
  async function kitchenTickets() {
    const response = await request.get('/api/restaurant/kds/queue', {
      params: { businessDate: initial.businessDate },
      headers: kitchen.headers,
    });
    expect(response.status()).toBe(200);
    const queue = await response.json();
    return queue.tickets.filter((ticket: { orderId: string }) => ticket.orderId === orderId);
  }
  expect(initial).toMatchObject({
    channel: 'TAKEAWAY',
    items: [],
    totals: { subtotal: '0' },
    settled: false,
    kitchenTickets: [],
  });

  const mutations: { path: string; body: unknown }[] = [];
  page.on('request', (outgoing) => {
    const path = new URL(outgoing.url()).pathname;
    if (outgoing.method() === 'POST' && /^\/api\/restaurant\/(orders|checkout|kds)\//.test(path)) {
      mutations.push({ path, body: outgoing.postDataJSON() });
    }
  });
  await page.getByRole('button', { name: new RegExp(fixture.menuItem.name) }).click();
  await page.getByRole('checkbox', { name: new RegExp(fixture.modifier.name) }).check();
  const quantity = page.getByRole('spinbutton', { name: 'Quantity', exact: true });
  const search = page.getByRole('textbox', { name: 'Menu search' });
  const add = page.getByRole('button', { name: `Add to order #${orderNumber}`, exact: true });
  await search.fill(fixture.menuItem.name);

  for (const [value, message] of [
    ['0', 'Value must be greater than or equal to 1.'],
    ['', 'Please fill out this field.'],
    ['-1', 'Value must be greater than or equal to 1.'],
    ['1.5', 'Please enter a valid value. The two nearest valid values are 1 and 2.'],
  ] as const) {
    for (const [entry, submit] of [
      ['click', () => add.click()],
      ['Enter', () => search.press('Enter')],
    ] as const) {
      await test.step(`${entry} refuses ${JSON.stringify(value)}`, async () => {
        await quantity.fill(value);
        await submit();
        await expect(quantity).toBeFocused();
        await expect(quantity).toHaveValue(value);
        await expect(quantity).toHaveJSProperty('validationMessage', message);
        await expect(page.getByText('Ticket empty. Select menu items.')).toBeVisible();
        expect(mutations).toEqual([]);
        expect(await savedOrder()).toEqual(initial);
        expect(await kitchenTickets()).toEqual([]);
      });
    }
  }

  await quantity.fill('2');
  const accepted = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/restaurant/orders/add-item'
  );
  await search.press('Enter');
  expect((await accepted).status()).toBe(201);
  await expect(page.getByText(`2 × ${fixture.menuItem.name}`, { exact: true })).toBeVisible();
  expect(mutations).toEqual([
    {
      path: '/api/restaurant/orders/add-item',
      body: expect.objectContaining({ orderId, quantity: 2 }),
    },
  ]);
  const saved = await savedOrder();
  expect(saved).toMatchObject({
    items: [{ name: fixture.menuItem.name, quantity: 2 }],
  });
  expect(Number(saved.totals.subtotal)).toBe(Number(fixture.expected.twoItemTotal));

  await page.getByRole('button', { name: 'Send whole order', exact: true }).click();
  await expect(page.getByText('Order sent to kitchen.')).toBeVisible();
  expect(await kitchenTickets()).toMatchObject([
    { items: [{ orderItemId: saved.items[0].id, name: fixture.menuItem.name, quantity: 2 }] },
  ]);
});
