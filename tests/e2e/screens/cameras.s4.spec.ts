import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser seed.');
test.skip(
  ({ isMobile }) => isMobile,
  'The desktop Chromium project owns the explicit viewport matrix.'
);

test.describe.configure({ mode: 'default' });

const route = '/pharmacy/cameras';
const menuName = 'Cameras';
const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const height = 1000;

const internalText = {
  'permission key': /\b(?:[a-z][\w-]*:)+(?:[a-z][\w-]*|\*)|\bpharmacyCameras\.\w+\b/,
  'internal ID':
    /\b(?:c[a-z0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:org|user|role|branch|stock_location|camera|cam|gateway|grant)_[a-z0-9_]+)\b/i,
  'missing value': /\b(?:undefined|null|NaN)\b/,
  'raw enum':
    /\b(?:[A-Z]{2,}(?:_[A-Z0-9]+)+|ACTIVE|INACTIVE|PENDING|CAPTURED|FAILED|PURGED|COUNTER|KITCHEN|SIMULATED)\b/,
  'UTC time': /\b(?:UTC|GMT)\b|\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|\+00:?00)\b/,
};

async function signIn(page: Page, role: 'owner' | 'cashier') {
  const email = role === 'owner' ? process.env.PHARMACY_E2E_ADMIN_EMAIL : PHARMACY_E2E.cashierEmail;
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password)
    throw new Error('Set the pharmacy E2E seed credentials before running S4.');

  await page.goto(`/login?callbackUrl=${encodeURIComponent(route)}`);
  const passwordField = page.getByLabel('Password', { exact: true });
  // The toggle verifies React has hydrated before the credentials form is submitted.
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password', exact: true }).click();
    }
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const shell = page.getByRole('main').and(page.locator('[data-slot=app-canvas]'));
  await expect(workspace.or(shell).first()).toBeVisible({ timeout: 90_000 });
  if (await workspace.isVisible()) await workspace.click();
  await expect(shell).toBeVisible({ timeout: 90_000 });
}

function observeLoad(page: Page) {
  const consoleErrors: string[] = [];
  const uncaughtErrors: string[] = [];
  const failedRequests: string[] = [];
  const serverErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => uncaughtErrors.push(error.message));
  page.on('requestfailed', (request) => {
    failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`);
  });
  page.on('response', (response) => {
    const status = response.status();
    if (status >= 500) serverErrors.push(`${status} ${response.url()}`);
    if (status >= 400) failedRequests.push(`${status} ${response.url()}`);
  });
  return { consoleErrors, uncaughtErrors, failedRequests, serverErrors };
}

async function checkAccessibleNames(page: Page) {
  const shell = page.locator('.studio-viewport');
  // Role locators keep accessibility-tree widgets and exclude the hidden native
  // bridge of Studio's composed select, while the native selectors catch
  // inputs (e.g. password fields) without an implicit ARIA role.
  const widgets = [
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'checkbox',
    'radio',
    'spinbutton',
    'slider',
    'switch',
  ] as const;
  const nativeFields = shell
    .locator('input:not([type=hidden]), textarea, select, [contenteditable=true]')
    .locator('xpath=self::*[not(ancestor-or-self::*[@aria-hidden="true" or @inert])]');
  const namedControls = widgets
    .map((role) => shell.getByRole(role))
    .reduce((all, role) => all.or(role), nativeFields)
    .filter({ visible: true });
  expect(await namedControls.count()).toBeGreaterThan(0);
  for (const control of await namedControls.all()) {
    await expect.soft(control).toHaveAccessibleName(/\S/, { timeout: 750 });
  }
}

async function checkKeyboard(page: Page) {
  const action = page.getByRole('button', { name: 'Register gateway', exact: true });
  await expect(action).toBeEnabled();
  const actionStyle = () =>
    action.evaluate((element) => {
      const css = getComputedStyle(element);
      return { outline: css.outline, boxShadow: css.boxShadow, borderColor: css.borderColor };
    });
  const atRest = await actionStyle();
  const tabStops = await page
    .locator('a[href], button, input, select, textarea, [tabindex], [contenteditable=true]')
    .count();
  for (let index = 0; index <= tabStops; index++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((element) => element === document.activeElement)) break;
  }
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport({ ratio: 1 });
  await expect(action.and(page.locator(':focus-visible'))).toBeFocused();
  await expect
    .poll(actionStyle, { message: 'Keyboard focus must visibly change the action' })
    .not.toEqual(atRest);
  await page.keyboard.press('Tab');
  await expect(action).not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(action).toBeFocused();
}

test.describe('seeded owner', () => {
  let cookies: Awaited<ReturnType<BrowserContext['cookies']>>;

  test.beforeAll(async ({ browser, baseURL, userAgent }) => {
    test.setTimeout(180_000);
    const login = await browser.newContext({ baseURL, userAgent });
    try {
      await signIn(await login.newPage(), 'owner');
      cookies = await login.cookies();
    } finally {
      await login.close();
    }
  });

  test.beforeEach(async ({ context }) => {
    await context.addCookies(cookies);
  });

  for (const width of widths) {
    for (const theme of themes) {
      test(`owner cameras at ${width}px in ${theme}`, async ({ page }) => {
        test.setTimeout(180_000);
        await page.setViewportSize({ width, height });
        await page.emulateMedia({
          colorScheme: theme,
          reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
        });
        await page.addInitScript((mode) => localStorage.setItem('theme', mode), theme);
        const load = observeLoad(page);

        expect((await page.goto(route))?.ok()).toBe(true);
        await expect(page).toHaveURL(/\/pharmacy\/cameras$/);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const main = page.getByRole('main');
        await expect(
          main.getByRole('heading', { name: 'Registered cameras', exact: true })
        ).toBeVisible({ timeout: 90_000 });
        await expect(page.locator('h1')).toHaveCount(1);
        await expect(main.getByRole('heading', { level: 1 })).toHaveText(menuName);

        const overflow = await main.evaluate((canvas) =>
          [document.documentElement, document.body, canvas].map(
            (element) => element.scrollWidth - element.clientWidth
          )
        );
        expect
          .soft(overflow, 'Document, body and app canvas must not scroll sideways')
          .toEqual([0, 0, 0]);

        await checkAccessibleNames(page);
        const shell = page.locator('.studio-viewport');
        const fields = await shell
          .locator('input:not([type=password]):visible, textarea:visible')
          .evaluateAll((elements) =>
            elements.map((element) => {
              const field = element as HTMLInputElement | HTMLTextAreaElement;
              return field.value || field.placeholder;
            })
          );
        const text = [await shell.innerText(), ...fields].join('\n');
        for (const [kind, pattern] of Object.entries(internalText)) {
          expect.soft(text.match(pattern)?.[0], `Visible copy contains a ${kind}`).toBeUndefined();
        }
        if (width >= 1024) {
          // Let the shared active pill finish moving before recording its position.
          const reports = page.getByRole('button', { name: 'Reports', exact: true });
          await expect(reports).toHaveAttribute('data-active', 'true');
          await expect(reports.locator('span.bg-primary')).toHaveCSS('transform', 'none');
        }
        await page.screenshot({
          path: `qa/pack4/s4/cameras-${width}-${theme}.png`,
          fullPage: true,
          animations: 'disabled',
          // The Studio canvas owns vertical scrolling. Expose all of it in the
          // artifact only, leaving the real layout in place for the assertions.
          style: `
          .studio-viewport { height: auto !important; min-height: 100dvh; overflow: visible !important; }
          .studio-shell { height: auto !important; }
          .studio-canvas { overflow: visible !important; }
          nextjs-portal { display: none !important; }
        `,
        });
        await checkKeyboard(page);
        expect.soft(load.consoleErrors, 'Browser console errors').toEqual([]);
        expect.soft(load.uncaughtErrors, 'Uncaught browser exceptions').toEqual([]);
        expect(load.failedRequests, 'Failed HTTP responses and network requests').toEqual([]);
      });
    }
  }

  test('owner never sees internal simulator source IDs in the viewport matrix', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const leaks: string[] = [];
    expect((await page.goto(route))?.ok()).toBe(true);
    for (const width of widths) {
      await page.setViewportSize({ width, height });
      for (const theme of themes) {
        await page.evaluate((mode) => localStorage.setItem('theme', mode), theme);
        expect((await page.reload())?.ok()).toBe(true);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(
          page.getByRole('heading', { name: 'Registered cameras', exact: true })
        ).toBeVisible({ timeout: 90_000 });
        const picker = page.getByRole('combobox', { name: /^Simulator source/ });
        await expect(picker).toBeVisible();
        const id = (await picker.innerText()).match(/\bsim-(?:camera|counter|fridge)-\d+\b/)?.[0];
        if (id) leaks.push(`${width}px ${theme}: ${id}`);
      }
    }
    // The simulator picker appends the internal source ID to its visible label.
    test.fail();
    expect(leaks, 'Visible copy must not contain internal simulator source IDs').toEqual([]);
  });
});

test('cashier sees Cameras or the standard owner-only state, never a load error', async ({
  page: loginPage,
  context,
}) => {
  test.setTimeout(180_000);
  await signIn(loginPage, 'cashier');
  await loginPage.close();
  const page = await context.newPage();
  const load = observeLoad(page);
  expect((await page.goto(route))?.ok()).toBe(true);
  await expect(page).toHaveURL(/\/pharmacy\/cameras$/);
  const main = page.getByRole('main');
  const opened = main.getByRole('heading', { name: 'Registered cameras', exact: true });
  const denied = main.getByRole('alert').filter({
    hasText: /^You do not have access to Camera settings\. To get it, ask the owner\.$/,
  });
  await expect(opened.or(denied)).toBeVisible({ timeout: 90_000 });
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(menuName);
  await expect(main.getByText('Camera settings could not be loaded.', { exact: true })).toHaveCount(
    0
  );
  expect.soft(load.uncaughtErrors, 'Uncaught browser exceptions').toEqual([]);
  expect(load.serverErrors, 'Server errors while resolving Cameras access').toEqual([]);
});
