import { resolve } from 'node:path';

import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser seed.');
test.skip(
  ({ isMobile }) => isMobile,
  'The desktop browser project sets every matrix viewport explicitly.'
);
test.describe.configure({ mode: 'default' });

test.beforeEach(({ baseURL }) => assertLocalHost(baseURL));

const screens = [
  {
    slug: 'counter',
    path: '/pharmacy/counter',
    menu: 'Counter',
    action: 'Open cash drawer',
    refusal: 'Sign in with an authorized pharmacy account to open this counter.',
  },
  {
    slug: 'day-close',
    path: '/pharmacy/counter/close',
    menu: 'Day close',
    action: 'Close and lock day',
    refusal:
      'This day-close screen requires day-close permission. Ask your workspace administrator to review your day-close permission.',
  },
] as const;
const widths = [375, 768, 1024, 1440];
const themes = ['light', 'dark'] as const;
const earlyDiscountRequest = '207 pharmacySales.billDiscountSetting: BAD_REQUEST';
const cashierPharmacistsRequest = '207 pharmacySafety.controlledPharmacists: FORBIDDEN';
const controls = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[contenteditable="true"]',
  '[role~="button"]',
  '[role~="link"]',
  '[role~="textbox"]',
  '[role~="searchbox"]',
  '[role~="combobox"]',
  '[role~="spinbutton"]',
  '[role~="checkbox"]',
  '[role~="radio"]',
  '[role~="switch"]',
  '[role~="slider"]',
  '[role~="listbox"]',
].join(', ');
const internalWords = [
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:pharmacy|sales|orders|inventory|sop|finance|organization|settings|platform):[a-z][a-z0-9:_-]*\b/,
  /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i,
  /\b(?:c[a-z0-9]{24}|[a-z][a-z_]*_pharmacy_counter_e2e(?:_[a-z0-9_]+)?)\b/,
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/,
  // Single-word enum values the counter and reconciliation render as cash, drawer or sale labels.
  /\b(?:OPEN|CLOSED|DRAFT|HELD|QUOTATION|COMPLETED|VOID|SETTLED|VOIDED|REFUNDED|UNPAID|PAID|CASH|CARD|TRANSFER|WALLET|CREDIT|LOYALTY|RAAST|JAZZCASH|EASYPAISA|PACK|BOX|STRIP|UNIT)\b/,
  /\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|\+00:00)\b|\b\d{1,2}:\d\d(?::\d\d)?\s*(?:[AP]M\s*)?(?:UTC|GMT|Z)\b/i,
];

function assertLocalHost(baseURL: string | undefined) {
  const host = baseURL ? new URL(baseURL).hostname : '';
  expect(host, 'The seeded workspace must be served locally').toMatch(
    /^(?:127\.0\.0\.1|\[::1\]|(?:[\w-]+\.)*localhost)$/
  );
}

async function signIn(page: Page, role: 'owner' | 'cashier') {
  const email = role === 'owner' ? process.env.PHARMACY_E2E_ADMIN_EMAIL : PHARMACY_E2E.cashierEmail;
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password)
    throw new Error('The pharmacy seed requires its synthetic login credentials.');

  await page.goto('/login');
  // The reveal action proves the login form is hydrated before credentials are submitted.
  await page.getByRole('button', { name: 'Show password' }).click();
  const passwordField = page.getByRole('textbox', { name: 'Password', exact: true });
  await expect(passwordField).toHaveAttribute('type', 'text');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const dashboard = page.getByRole('heading', {
    name: role === 'owner' ? 'Owner command centre' : 'Your work today',
    exact: true,
  });
  await expect(chooser.or(dashboard)).toBeVisible({ timeout: 45_000 });
  if (await chooser.isVisible()) await chooser.click();
  await expect(dashboard).toBeVisible();
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  const batches: Promise<void>[] = [];
  // Navigation cancels pending dashboard prefetches. These did not originate on the screen.
  const requests = new WeakSet<Request>();
  page.on('request', (request) => requests.add(request));
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    if (requests.has(request))
      errors.push(
        `${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`
      );
  });
  page.on('response', (response) => {
    if (!requests.has(response.request())) return;
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400) errors.push(`${response.status()} ${path}`);
    if (response.status() !== 207 || !path.startsWith('/api/trpc/')) return;
    // A mixed tRPC batch returns 207 even when an individual procedure failed.
    batches.push(
      response
        .json()
        .then((results: { error?: { json?: { data?: { path?: string; code?: string } } } }[]) => {
          for (const result of results) {
            if (!result.error) continue;
            const data = result.error.json?.data;
            errors.push(`207 ${data?.path ?? path}: ${data?.code ?? 'procedure failed'}`);
          }
        })
        .catch(() => {
          errors.push(`207 ${path}: unreadable mixed response`);
        })
    );
  });
  return async () => {
    // Let the screen's initial requests finish so late client failures cannot escape the check.
    await page.waitForLoadState('networkidle');
    await Promise.all(batches);
    return errors;
  };
}

async function visibleCopy(page: Page) {
  return page.locator('body').evaluate((body) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const text: string[] = [];
    // Read rendered text nodes before any CSS uppercase transformation of designed headings.
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !parent ||
        parent.closest('script, style, noscript, template, [inert]') ||
        !parent.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      )
        continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (range.getClientRects().length && node.textContent?.trim()) text.push(node.textContent);
    }
    return text.join(' ');
  });
}

async function checkNames(page: Page) {
  const visibleControls = page
    .locator(controls)
    .filter({ visible: true })
    .and(page.locator(':not([inert], [inert] *, [aria-hidden="true"], [aria-hidden="true"] *)'));
  for (const control of await visibleControls.all()) {
    await expect.soft(control).toHaveAccessibleName(/\S/, { timeout: 1000 });
  }
}

async function tabTo(page: Page, control: Locator) {
  await expect(control).toBeEnabled();
  const budget =
    (await page.locator(controls).count()) + (await page.locator('[tabindex]').count()) + 1;
  for (let i = 0; i < budget; i++) {
    await page.keyboard.press('Tab');
    if (await control.evaluate((el) => el === document.activeElement)) break;
  }
  await expect(control).toBeFocused({ timeout: 1000 });
}

function paint(el: Element) {
  const css = getComputedStyle(el);
  const outline = css.outlineStyle === 'none' ? '' : css.outline;
  return `${outline}|${css.boxShadow}|${css.borderColor}|${css.backgroundColor}`;
}

function assertCleanLoad(errors: string[], known: string[] = []) {
  const onlyKnown =
    errors.length === known.length && known.every((error) => errors.includes(error));
  // A new error (or a preceding soft assertion) must still fail as a regression.
  test.fail(known.length > 0 && (!errors.length || onlyKnown) && !test.info().errors.length);
  expect(errors, 'console, page and request errors').toEqual([]);
}

let ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>>;
test.describe('owner visual matrix', () => {
  test.beforeAll(async ({ browser, baseURL }, testInfo) => {
    testInfo.setTimeout(90_000);
    assertLocalHost(baseURL);
    const session = await browser.newPage({ baseURL });
    try {
      await signIn(session, 'owner');
      ownerCookies = await session.context().cookies();
    } finally {
      await session.close();
    }
  });

  for (const screen of screens) {
    for (const width of widths) {
      for (const theme of themes) {
        test(`owner · ${screen.menu} · ${width}px · ${theme}`, async ({ page }) => {
          test.setTimeout(90_000);
          await page.setViewportSize({ width, height: 900 });
          await page.emulateMedia({
            colorScheme: theme,
            reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
          });
          // Keep each device and theme isolated without reusing a counter's local storage.
          await page.context().addCookies(ownerCookies);
          await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
          const errors = watchErrors(page);
          const response = await page.goto(screen.path);
          expect(response?.ok()).toBe(true);
          await expect(page).toHaveURL(new RegExp(`${screen.path}$`));
          const action = page.getByRole('button', { name: screen.action, exact: true });
          await expect(action).toBeVisible({ timeout: 30_000 });
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          if (screen.slug === 'counter') await expect(action).toBeEnabled({ timeout: 30_000 });
          await errors();
          await page.screenshot({
            path: resolve('qa/pack4/s6', `${screen.slug}-${width}-${theme}.png`),
            fullPage: true,
            animations: 'disabled',
            // Omit developer chrome and unclip the Day close scroll canvas for the capture only.
            style: [
              'nextjs-portal { display: none; }',
              screen.slug === 'day-close'
                ? ':is(.studio-viewport, .studio-shell, .studio-canvas) { height: auto; overflow: visible; } .studio-viewport { min-height: 100dvh; }'
                : '',
            ].join('\n'),
          });
          await expect.soft(page.locator('h1')).toHaveCount(1);
          await expect
            .soft(page.getByRole('heading', { level: 1, name: screen.menu, exact: true }))
            .toBeVisible();
          const overflow = await page.evaluate(() => {
            const root = document.documentElement;
            return Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth;
          });
          expect.soft(overflow, 'horizontal document overflow in pixels').toBeLessThanOrEqual(0);
          await checkNames(page);
          const copy = await visibleCopy(page);
          for (const internal of internalWords)
            expect
              .soft(copy.match(internal), `visible internal text matching ${internal}`)
              .toBeNull();

          await test.step('Tab reaches the main action and shows a focus indicator', async () => {
            if (screen.slug === 'day-close') {
              // Enable the main action via its confirmation control without locking the day.
              const confirmation = page.getByRole('checkbox', {
                name: /I have counted every drawer/,
              });
              await tabTo(page, confirmation);
              await page.keyboard.press('Space');
              await expect(confirmation).toBeChecked();
            }
            const unfocused = await action.evaluate(paint);
            await tabTo(page, action);
            await expect(action).toBeInViewport({ ratio: 0.5 });
            await expect(action.and(page.locator(':focus-visible'))).toHaveCount(1);
            await expect.poll(() => action.evaluate(paint)).not.toBe(unfocused);
          });
          // Counter requests its bill discount setting before the branch has loaded.
          assertCleanLoad(await errors(), screen.slug === 'counter' ? [earlyDiscountRequest] : []);
        });
      }
    }
  }
});

for (const screen of screens) {
  test(`cashier · ${screen.menu} opens or offers the standard permission refusal`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await signIn(page, 'cashier');
    const errors = watchErrors(page);
    const response = await page.goto(screen.path);
    expect(response?.ok()).toBe(true);
    await expect(page).toHaveURL(new RegExp(`${screen.path}$`));
    await expect(
      page.getByRole('heading', { level: 1, name: screen.menu, exact: true })
    ).toBeVisible();
    const action = page.getByRole('button', { name: screen.action, exact: true });
    const refusal = page.getByRole('status').and(page.getByText(screen.refusal, { exact: true }));
    await expect(action.or(refusal)).toBeVisible({ timeout: 30_000 });
    // Counter starts the discount read too early and asks for controlled pharmacists as a cashier.
    assertCleanLoad(
      await errors(),
      screen.slug === 'counter' ? [earlyDiscountRequest, cashierPharmacistsRequest] : []
    );
  });
}
