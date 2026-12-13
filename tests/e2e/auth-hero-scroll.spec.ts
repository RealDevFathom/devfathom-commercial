import { expect, test, type Locator, type Page } from '@playwright/test';

const viewport = { width: 1024, height: 520 };

async function heroRect(hero: Locator) {
  return hero.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  });
}

async function scrollTo(page: Page, y: number) {
  await page.evaluate((top) => window.scrollTo(0, top), y);
}

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop split layout only');
  await page.setViewportSize(viewport);
});

test('sign-in hero and form are reachable at 1024x520', async ({ page }) => {
  await page.goto('/login?vertical=pharmacy');
  const hero = page.locator('.studio-auth-hero');
  await expect(hero).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const heroOverflow = await hero.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(heroOverflow).toBeLessThanOrEqual(1);
  await expect(hero.locator(':scope > :last-child')).toBeInViewport({ ratio: 1 });

  const formPanel = page.locator('.studio-auth-main');
  const signIn = formPanel.getByRole('button', { name: 'Sign in', exact: true });
  await formPanel.hover();
  await page.mouse.wheel(0, viewport.height);
  await expect.poll(() => formPanel.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(signIn).toBeInViewport({ ratio: 1 });
  await signIn.click({ trial: true });

  await formPanel.evaluate((el) => {
    el.scrollTop = 0;
  });
  await formPanel.getByRole('link', { name: 'Forgot password?' }).focus();
  await page.keyboard.press('Tab');
  await expect(signIn).toBeFocused();
  // Tab can place the focus indicator at the edge of the scrolling panel.
  await expect(signIn).toBeInViewport({ ratio: 0.95 });
  const documentOverflow = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight
  );
  expect(documentOverflow).toBeLessThanOrEqual(1);
});

test('registration hero is fully reachable at 1024x520', async ({ page }) => {
  await page.goto('/login/register?vertical=pharmacy');
  const hero = page.locator('.studio-auth-hero');
  await expect(hero).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  // The long form scrolls with the document while the hero stays alongside it.
  const heroBox = await hero.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(heroBox.scrollHeight).toBeLessThanOrEqual(heroBox.clientHeight + 1);

  const { scrollHeight, innerHeight } = await page.evaluate(() => ({
    scrollHeight: document.documentElement.scrollHeight,
    innerHeight: window.innerHeight,
  }));
  expect(scrollHeight).toBeGreaterThan(innerHeight);

  await scrollTo(page, Math.floor((scrollHeight - innerHeight) / 2));
  const mid = await heroRect(hero);
  expect(mid.top).toBeLessThanOrEqual(1);
  expect(mid.bottom).toBeGreaterThanOrEqual(innerHeight - 1);

  // At the end of the page the hero's bottom edge and setup guide are on screen.
  await scrollTo(page, scrollHeight);
  const end = await heroRect(hero);
  expect(end.bottom).toBeLessThanOrEqual(innerHeight + 1);
  expect(end.bottom).toBeGreaterThan(0);

  const last = await hero.evaluate((el) => {
    const child = el.lastElementChild;
    if (!child) throw new Error('auth hero has no children');
    return { bottom: child.getBoundingClientRect().bottom };
  });
  expect(last.bottom).toBeLessThanOrEqual(innerHeight + 1);
  expect(last.bottom).toBeGreaterThan(0);
});
