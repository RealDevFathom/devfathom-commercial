import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

import { chooseSelectField, selectFieldNative } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { screenOwner } from './screen-owner';
import { watchRequestFailures } from './route-prefetch';
import { signIn } from './screen-sign-in';

const fixture = screenOwner('s20', ['pharmacy:counter', 'pharmacy:manage']);
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires a fresh, disposable pharmacy seed.');
test.describe.configure({ mode: 'default', timeout: 120_000 });

const widths = [375, 768, 1024, 1440];
const themes = ['light', 'dark'] as const;
type Screen = {
  path: string;
  heading: string;
  ready: string | RegExp;
  action?: { role: 'button'; name: string | RegExp };
  noAccess?: string;
};

const screens: Screen[] = [
  {
    path: 'pharmacist-check',
    heading: 'Pharmacist check at each sale',
    ready: 'Pharmacist check at each sale',
    action: { role: 'button', name: /Turn the pharmacist check (?:off|back on)/ },
  },
  {
    path: 'pin',
    heading: 'Your PIN',
    ready: 'Create your PIN',
    action: { role: 'button', name: 'Save PIN' },
    noAccess: 'Your PIN is not available here',
  },
  {
    path: 'printers',
    heading: 'Printer settings',
    ready: 'Test print',
    action: { role: 'button', name: 'Save printer settings' },
  },
  {
    path: 'provider-refunds',
    heading: 'Provider refund account',
    ready: 'Current liability',
    noAccess: 'Finance access is required to view this account.',
  },
  {
    path: 'receipts',
    heading: 'Receipt design',
    ready: 'Preview paper',
    action: { role: 'button', name: 'Save design' },
  },
];

const controlSelector = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="spinbutton"]',
  '[role="slider"]',
  '[role="radio"]',
  '[role="checkbox"]',
  '[role="switch"]',
].join(', ');

const internalText = [
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:admin|camera|finance|organization|pharmacy|reports|settings|sop):[a-z][a-z0-9-]+(?::[a-z][a-z0-9-]+)*\b/,
  /\b(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|c[a-z\d]{24}|[a-z]{2}[\d][a-z\d]{21}|(?:branch|org|user|role|gateway|staff|export|device|receipt)_[a-z\d_]{5,})\b/i,
  /\b(?:[A-Z][A-Z\d]*(?:_[A-Z\d]+)+|ADMIN|EMPLOYEE|ALLOW|DENY|ACTIVE|INACTIVE|REVOKED|PENDING|FAILED|COMPLETED|READY|QUEUED|RUNNING|EXPIRED|OFF|ON|ENABLED|DISABLED)\b/,
  /\b(?:\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]00:00)|\d{1,2}:\d\d(?::\d\d)?(?:\s*[AP]M)?\s*(?:UTC|GMT))\b/i,
];
const errorCopy =
  /application error|something went wrong|this page could not be found|could not (?:be loaded|be shown|be read)|failed to load|internal server error/i;

async function waitForPin(main: Locator, owner: boolean) {
  await expect(main.getByLabel('Your current password', { exact: true })).toBeVisible();
  await expect(main.getByLabel('Type the PIN again', { exact: true })).toBeVisible();
  if (owner) {
    await expect(main.getByRole('heading', { name: 'Staff PINs', exact: true })).toBeVisible();
    await expect(
      main.getByText(PHARMACY_E2E.pharmacistName, { exact: true }).first()
    ).toBeVisible();
    await expect(main.getByText('Loading staff…')).toHaveCount(0);
  }
}

function watchErrors(page: Page) {
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on('pageerror', (error) => consoleErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  watchRequestFailures(page, (request) => {
    const error = request.failure()?.errorText;
    failedRequests.push(`${request.method()} ${request.url()} ${error}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
  });
  return { consoleErrors, failedRequests };
}

function focusStyle(el: Element) {
  const style = getComputedStyle(el);
  return {
    visible: el.matches(':focus-visible'),
    indicator: {
      outline:
        style.outlineStyle === 'none' || !parseFloat(style.outlineWidth) ? '' : style.outline,
      shadow: style.boxShadow,
      border: style.borderColor,
      decoration: style.textDecoration,
      background: style.backgroundColor,
    },
  };
}

async function tabTo(page: Page, action: Locator) {
  const { indicator: before } = await action.evaluate(focusStyle);
  const visited = await page.evaluateHandle(() => ({
    seen: new Set<Element>(),
    previous: null as Element | null,
    repeats: 0,
  }));
  try {
    for (let step = 0; step < 250; step++) {
      await page.keyboard.press('Tab');
      if (await action.evaluate((el) => el === document.activeElement)) break;
      const trapped = await visited.evaluate((state) => {
        let current = document.activeElement;
        while (current?.shadowRoot?.activeElement) current = current.shadowRoot.activeElement;
        if (!current) return false;
        // Native date inputs can have several keyboard stops under one active element.
        if (state.previous === current) return ++state.repeats >= 12;
        if (state.seen.has(current)) return true;
        state.seen.add(current);
        state.previous = current;
        state.repeats = 0;
        return false;
      });
      if (trapped) break;
    }
    await expect(action, 'Tab reaches the primary action').toBeFocused({ timeout: 1_000 });
    expect((await action.evaluate(focusStyle)).visible, 'Uses keyboard focus').toBe(true);
    await expect
      .poll(async () => (await action.evaluate(focusStyle)).indicator, {
        message: 'Keyboard focus visibly changes the control',
        timeout: 1_000,
      })
      .not.toEqual(before);
    await page.keyboard.press('Tab');
    await expect(action, 'Tab can leave the primary action').not.toBeFocused({ timeout: 1_000 });
  } finally {
    await visited.dispose();
  }
}

let ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>>;
let cashierCookies: typeof ownerCookies;
let prepared = false;

test.beforeAll(async ({ browser, baseURL }, info) => {
  test.setTimeout(120_000);
  test.skip(info.project.name === 'mobile-chromium', 'The S20 suite runs its own viewport matrix.');
  await fixture.setup(baseURL);
  prepared = true;
  const context = await browser.newContext({ baseURL });
  try {
    await signIn(await context.newPage(), fixture.email);
    ownerCookies = await context.cookies();
  } finally {
    await context.close();
  }
});

test.afterAll(async () => {
  if (prepared) await fixture.teardown();
});

// The Settings action describes what the owner can do. The destination names the account.
test('owner opens the provider refund account from Settings with the keyboard', async ({
  page,
}) => {
  await page.context().addCookies(ownerCookies);
  const errors = watchErrors(page);
  await page.goto('/settings');
  const link = page.getByRole('link', { name: 'View the provider refund account', exact: true });
  const path = '/pharmacy/settings/provider-refunds';
  await expect(link).toHaveAttribute('href', path);
  await link.press('Enter');
  await expect(page).toHaveURL(path);
  const main = page.getByRole('main');
  await expect(
    main.getByRole('heading', { level: 1, name: 'Provider refund account', exact: true })
  ).toBeVisible();
  await expect(main.getByText('Current liability', { exact: true })).toBeVisible();
  expect(errors).toEqual({ consoleErrors: [], failedRequests: [] });
});

for (const screen of screens) {
  for (const width of widths) {
    for (const theme of themes) {
      test(`owner · ${screen.path} · ${width} · ${theme}`, async ({ browser, baseURL }) => {
        const context = await browser.newContext({
          baseURL,
          viewport: { width, height: 900 },
          deviceScaleFactor: 1,
          colorScheme: theme,
          reducedMotion: theme === 'light' ? 'no-preference' : 'reduce',
          timezoneId: 'Asia/Karachi',
          storageState: {
            cookies: ownerCookies,
            // Apply the theme to the app origin only, not the sandboxed receipt frame.
            origins: [
              { origin: new URL(baseURL!).origin, localStorage: [{ name: 'theme', value: theme }] },
            ],
          },
        });
        try {
          const page = await context.newPage();
          const { consoleErrors, failedRequests } = watchErrors(page);
          const response = await page.goto(`/pharmacy/settings/${screen.path}`);
          const main = page.locator('#main-content');
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await expect(main.getByText(screen.ready, { exact: true }).first()).toBeVisible();
          if (screen.path === 'pin') await waitForPin(main, true);
          // The ready label waits for the screen data. Background shell work can outlive it.
          await page.waitForLoadState('load');
          await page.evaluate(() => document.fonts.ready.then(() => undefined));

          // The Studio top navigation uses a JavaScript spring. Playwright's CSS
          // animation setting alone can still catch the highlight between links.
          await page.waitForFunction(() => {
            const active = document.querySelector(
              '.studio-navigation [data-active="true"], .studio-navigation [aria-current="page"]'
            );
            const highlight = active?.querySelector('span.absolute');
            if (!active || !highlight) return true;
            const target = active.getBoundingClientRect();
            const pill = highlight.getBoundingClientRect();
            return Math.abs(pill.x - target.x) < 1 && Math.abs(pill.width - target.width) < 1;
          });

          const shot = resolve(
            'qa/pack4/s20',
            `${screen.path.replaceAll('/', '-')}-${width}-${theme}.png`
          );
          await mkdir(resolve('qa/pack4/s20'), { recursive: true });
          await page.screenshot({
            path: shot,
            fullPage: true,
            animations: 'disabled',
            // The Studio canvas normally scrolls within the fixed-height shell.
            style: `
              .studio-viewport { height: auto !important; min-height: 100dvh; }
              .studio-shell:has(#main-content) { height: auto !important; min-height: calc(100dvh - 44px); }
              #main-content { overflow-y: visible !important; }
              nextjs-portal { display: none; }
            `,
          });

          expect(response?.ok(), 'Successful owner document response').toBe(true);
          expect(new URL(page.url()).pathname).toBe(`/pharmacy/settings/${screen.path}`);
          expect(await main.innerText()).not.toMatch(errorCopy);
          await expect(page.locator('h1')).toHaveCount(1);
          await test.step('heading', () =>
            expect(page.locator('h1')).toHaveText(screen.heading, { timeout: 1_000 }));
          await test.step('overflow', async () => {
            const overflow = await main.evaluate((canvas) =>
              [document.documentElement, document.body, canvas].map(
                (element) => element.scrollWidth - element.clientWidth
              )
            );
            expect(
              Math.max(...overflow),
              'The document, body and canvas do not overflow horizontally'
            ).toBeLessThanOrEqual(0);
          });
          await test.step('names', async () => {
            const controls = page.locator(controlSelector).filter({ visible: true });
            const failures: unknown[] = [];
            for (const control of await controls.all()) {
              if (await control.evaluate((el) => !!el.closest('[aria-hidden="true"], [inert]')))
                continue;
              try {
                await expect(control).toHaveAccessibleName(/\S/, { timeout: 500 });
              } catch (error) {
                failures.push(error);
              }
            }
            if (failures.length) throw new AggregateError(failures, 'Unnamed controls');
          });
          await test.step('keyboard', async () => {
            if (screen.action) {
              const action = main.getByRole(screen.action.role, {
                name: screen.action.name,
                exact: true,
              });
              await expect(action).toBeVisible({ timeout: 2_000 });
              // Enable Save using a local unsaved draft. Never submit it or print.
              if (screen.path === 'printers') {
                const paper = main.getByRole('combobox', { name: 'Receipt printer and paper' });
                const current = await (await selectFieldNative(paper)).inputValue();
                await chooseSelectField(paper, current === 'A4' ? 'THERMAL' : 'A4');
                await page.locator('h1').click();
              }
              if (screen.path === 'receipts') {
                await main
                  .getByRole('textbox', { name: 'Footer', exact: true })
                  .fill('S20 synthetic draft');
                await page.locator('h1').click();
              }
              await expect(action).toBeEnabled({ timeout: 1_000 });
              await tabTo(page, action);
            } else {
              // The refund account is read-only. Follow the keyboard skip link to its content.
              const skip = page.getByRole('link', { name: 'Skip to content' });
              await page.keyboard.press('Tab');
              await expect(skip).toBeFocused();
              expect((await skip.evaluate(focusStyle)).visible).toBe(true);
              await page.keyboard.press('Enter');
              await expect(main).toBeFocused();
              await page.keyboard.press('Tab');
              await expect(main).not.toBeFocused();
            }
          });
          await test.step('text', async () => {
            // Use rendered text nodes before CSS text-transform: a styled human label
            // such as “On” is not the raw enum “ON”.
            const copy = await page.evaluate(() => {
              const range = document.createRange();
              const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
              const visible: string[] = [];
              while (walker.nextNode()) {
                const node = walker.currentNode;
                const parent = node.parentElement;
                if (
                  !parent ||
                  !node.textContent?.trim() ||
                  getComputedStyle(parent).visibility !== 'visible'
                )
                  continue;
                range.selectNodeContents(node);
                if (range.getClientRects().length) visible.push(node.textContent);
              }
              return visible.join(' ');
            });
            const matches = internalText.flatMap((pattern) => copy.match(pattern)?.[0] ?? []);
            expect(matches, 'Visible internal text').toEqual([]);
          });
          await test.step('console', async () =>
            expect(consoleErrors, 'Console and runtime errors').toEqual([]));
          await test.step('requests', async () =>
            expect(failedRequests, 'Network failures and HTTP error responses').toEqual([]));
        } finally {
          await context.close();
        }
      });
    }
  }
}

for (const screen of screens) {
  test(`cashier · ${screen.path} opens or clearly refuses access`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL });
    try {
      if (!cashierCookies) {
        await signIn(await context.newPage(), PHARMACY_E2E.cashierEmail);
        cashierCookies = await context.cookies();
      } else {
        await context.addCookies(cashierCookies);
      }
      const page = await context.newPage();
      const errors = watchErrors(page);
      const response = await page.goto(`/pharmacy/settings/${screen.path}`);
      const main = page.locator('#main-content');
      const heading = main.getByRole('heading', { name: screen.heading, level: 1, exact: true });
      const refused = main.getByText(
        screen.noAccess ??
          /permission required|this screen is not open to your role|not included in your plan/i,
        { exact: true }
      );
      await expect(heading.or(refused).first()).toBeVisible();
      const ready = main.getByText(screen.ready, { exact: true });
      await expect(ready.or(refused).first()).toBeVisible();
      await page.waitForLoadState('load');
      const denied = await refused.first().isVisible();
      if (!denied && screen.path === 'pin') await waitForPin(main, false);
      expect([200, ...(denied ? [403] : [])]).toContain(response?.status());
      expect(await main.innerText()).not.toMatch(errorCopy);
      const consoleErrors = errors.consoleErrors.filter(
        (error) => !(denied && /403 \(Forbidden\)/.test(error))
      );
      expect(errors.failedRequests.filter((error) => !(denied && /^403 /.test(error)))).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}
