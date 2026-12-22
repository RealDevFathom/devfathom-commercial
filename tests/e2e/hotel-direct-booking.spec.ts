import { expect, test } from '@playwright/test';

// This scenario writes to the synthetic Harbour Light tenant. Keep the private
// link and request bodies out of retained browser artifacts, even on failure.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
test.skip(process.env.HOTEL_DEMO_E2E !== '1', 'Run with the local hotel demo fixture.');

test('a visitor can hold, confirm, reopen and cancel a direct booking', async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(120_000);
  expect(new URL(baseURL!).hostname).toBe('harbour-light-demo.localhost');
  const day = Date.now() + (isMobile ? 29 : 21) * 86_400_000;
  const arrival = new Date(day).toISOString().slice(0, 10);
  const departure = new Date(day + 86_400_000).toISOString().slice(0, 10);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = (name: string) => page.getByLabel(name, { exact: true });
  let failed = false;
  let leaked = false;
  page.on('pageerror', () => (failed = true));
  page.on('console', (message) => {
    if (message.type() === 'error') failed = true;
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has('token') || request.headers().referer?.includes('token='))
      leaked = true;
  });

  await page.goto('/book/harbour-light-demo');
  await field('Arrival').fill(arrival);
  await field('Departure').fill(departure);
  await button('Check availability').click();
  await field('First name').fill('Demo');
  await field('Last name').fill('Traveller');
  await field('Email').fill('visitor@example.test');
  await button('Hold this stay').click();
  await expect(button('Confirm reservation')).toBeVisible();
  expect(/^#token=[a-f0-9]{64}$/.test(new URL(page.url()).hash)).toBe(true);
  await button('Confirm reservation').click();
  await expect(page.getByText(/Your reservation is confirmed/)).toBeVisible();
  await page.reload();
  await button('Cancel reservation').click();
  await expect(button('Keep reservation')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(button('Keep reservation')).toBeHidden();
  await button('Cancel reservation').click();
  await button('Yes, cancel').click();
  await expect(page.getByText('Your reservation has been cancelled.')).toBeVisible();
  expect(leaked).toBe(false);
  expect(failed).toBe(false);
});
