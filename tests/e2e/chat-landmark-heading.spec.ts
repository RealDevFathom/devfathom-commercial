import { expect, test } from '@playwright/test';

const seedPassword = process.env.CHAT_E2E_SEED_PASSWORD;

test('Chat has one main landmark and a visible page heading', async ({ page, baseURL }) => {
  test.skip(!seedPassword, 'Set CHAT_E2E_SEED_PASSWORD for a disposable, seeded local workspace');
  test.slow();
  expect(new URL(baseURL!).hostname).toBe('devfathom.localhost');

  await page.goto('/login?callbackUrl=%2Fchat');
  const password = page.getByLabel('Password', { exact: true });
  await expect
    .poll(async () => {
      if ((await password.getAttribute('type')) === 'password') {
        await page.getByRole('button', { name: 'Show password' }).click();
      }
      return password.getAttribute('type');
    })
    .toBe('text');
  await page.getByLabel('Email', { exact: true }).fill('alex@company.com');
  await password.fill(seedPassword!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/chat$/, { timeout: 60_000 });
  const main = page.locator('#main-content');
  const general = main.getByRole('button', { name: /^general(?:\s+\d+\+?)?$/ });
  await expect(general).toBeVisible({ timeout: 30_000 });
  const heading = main.getByRole('heading', { level: 1, name: 'Chat', exact: true });
  await expect.soft(page.getByRole('main', { includeHidden: true })).toHaveCount(1);
  await expect.soft(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect.soft(heading).toBeVisible();
  if (test.info().errors.length) return;

  const skipLink = page.getByRole('link', { name: 'Skip to content', exact: true });
  // Start from the shell main after hydration so the composer cannot steal initial focus.
  await main.focus();
  for (let step = 0; step < 50; step++) {
    await page.keyboard.press('Shift+Tab');
    if (await skipLink.evaluate((link) => link === document.activeElement)) break;
  }
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(main).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(main.getByRole('button', { name: /^Jump to a channel or person…/ })).toBeFocused();

  // On narrow screens the heading and landmark must survive switching panes.
  if (await page.evaluate(() => !matchMedia('(min-width: 48rem)').matches)) {
    await general.click();
    const back = main.getByRole('button', { name: 'Back to channels' });
    await expect(back).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(page.getByRole('main')).toHaveCount(1);
    await back.click();
    await expect(general).toBeVisible();
    await expect(heading).toBeVisible();
  }
});
