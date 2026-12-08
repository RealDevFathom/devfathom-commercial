import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { resolve } from 'node:path';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable Pharmacy counter seed.');

const route = '/pharmacy/khata';
const menuName = 'Khata';
const widths = [
  [375, 812],
  [768, 1024],
  [1024, 768],
  [1440, 900],
] as const;
const themes = ['light', 'dark'] as const;
type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

async function signIn(browser: Browser, baseURL: string | undefined, email: string | undefined) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (
    !baseURL ||
    !['127.0.0.1', 'localhost', 'www.localhost'].includes(new URL(baseURL).hostname)
  ) {
    throw new Error('Khata S9 requires a local app serving the disposable Pharmacy seed.');
  }
  if (!email || !password) throw new Error('Set the Pharmacy E2E seed credentials.');

  const context = await browser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    await page.goto('/login');
    const passwordField = page.locator('input[name="password"]');
    // The show-password toggle only works after the sign-in form hydrates.
    await expect(async () => {
      if ((await passwordField.getAttribute('type')) === 'password') {
        await page.getByRole('button', { name: 'Show password', exact: true }).click();
      }
      await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 750 });
    }).toPass({ timeout: 30_000 });
    await page.getByLabel('Email', { exact: true }).fill(email);
    await passwordField.fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    const destination = page.waitForURL(/\/(dashboard|pharmacy)(?:[/?#]|$)/, {
      waitUntil: 'commit',
    });
    const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
    await Promise.race([destination, workspace.waitFor()]);
    if (await workspace.isVisible()) await workspace.click();
    await destination;
    return await context.storageState();
  } finally {
    await context.close();
  }
}

function browserErrors(page: Page) {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText;
    // Closing a menu intentionally cancels speculative navigation, not the Khata load.
    if (reason === 'net::ERR_ABORTED' && request.headers()['next-router-prefetch']) return;
    errors.push(`${request.method()} ${request.url()} ${reason}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

async function expectNamedControls(page: Page) {
  const roles = [
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'checkbox',
    'radio',
    'switch',
    'slider',
    'spinbutton',
  ] as const;
  const nativeFields = page
    .locator('input:not([type="hidden"]), select, textarea')
    .filter({ visible: true })
    .and(page.locator(':not([aria-hidden="true"], [aria-hidden="true"] *)'));
  const controls = roles.reduce((found, role) => found.or(page.getByRole(role)), nativeFields);
  for (const control of await controls.all()) {
    await expect(control).toHaveAccessibleName(/\S/);
  }
}

async function expectMenuHeading(page: Page, h1: Locator) {
  const openMenu = page.getByRole('button', { name: 'Open menu', exact: true });
  const mobile = await openMenu.isVisible();
  const navigation = mobile
    ? page.getByRole('dialog', { name: 'Mobile navigation', exact: true })
    : page.getByRole('navigation', { name: 'Primary navigation', exact: true });
  const toggle = mobile ? openMenu : navigation.getByRole('button', { name: 'Sell', exact: true });
  await toggle.click();
  const item = navigation.getByRole('link').and(page.locator(`[href="${route}"]`));
  await expect(item).toBeVisible();
  await expect(item).toHaveAccessibleName(menuName);
  await expect(h1).toHaveText((await item.innerText()).trim());
  await expectNamedControls(page);
  await page.keyboard.press('Escape');
  await expect(item).toBeHidden();
}

function focusPaint(action: Locator) {
  return action.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      focusVisible: element.matches(':focus-visible'),
      outline: style.outline,
      outlineWidth: parseFloat(style.outlineWidth),
      outlineStyle: style.outlineStyle,
      outlineColor: style.outlineColor,
      shadow: style.boxShadow,
    };
  });
}

async function expectKeyboardAction(page: Page, action: Locator) {
  const initial = await focusPaint(action);
  const stopBudget = await page
    .locator('a[href], button, input, select, textarea, [tabindex]')
    .count();
  const visited = await page.evaluateHandle(() => new WeakSet<Element>());
  try {
    for (let step = 0; step < stopBudget + 2; step++) {
      await page.keyboard.press('Tab');
      if (await action.evaluate((element) => element === document.activeElement)) break;
      const repeated = await visited.evaluate((stops) => {
        const element = document.activeElement;
        if (!element) return false;
        const seen = stops.has(element);
        stops.add(element);
        return seen;
      });
      expect(repeated, 'Tab revisited a stop before reaching Show branch').toBe(false);
    }
  } finally {
    await visited.dispose();
  }
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport();
  await expect
    .poll(
      async () => {
        const focused = await focusPaint(action);
        const outline =
          focused.outline !== initial.outline &&
          focused.outlineWidth > 0 &&
          !['none', 'hidden'].includes(focused.outlineStyle) &&
          focused.outlineColor !== 'rgba(0, 0, 0, 0)';
        const ring = focused.shadow !== 'none' && focused.shadow !== initial.shadow;
        return focused.focusVisible && (outline || ring);
      },
      { message: 'Show branch paints a visible keyboard focus indicator' }
    )
    .toBe(true);
}

const internals = {
  permission: /\b[a-z][a-z-]*:(?:[a-z][a-z-]*\b|\*(?!\w))/i,
  id: /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|c[a-z0-9]{24}|[0-9A-HJKMNP-TV-Z]{26}|(?:org|branch|user|fam|family|account|role|perm|package|module)[_-][a-z\d][a-z\d_-]{1,})\b/i,
  missing: /\b(?:undefined|null|NaN)\b/,
  enum: /\b(?:[A-Z]{2,}(?:_[A-Z0-9]+)+|ADMIN|MEMBER|OWNER|CASHIER|PHARMACY|ACTIVE|INACTIVE|CHARGE|PAYMENT|REFUND|FORBIDDEN|UNAUTHORIZED|PENDING|SUSPENDED)\b/,
  utc: /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|\+00:?00)|\d{1,2}:\d{2}(?::\d{2})?\s*(?:Z|UTC|GMT)|UTC\s*\d{1,2}:\d{2})\b/,
};

async function visibleCopy(page: Page) {
  // Raw text preserves the difference between an enum and Studio's uppercase eyebrow styling.
  return page.locator('body').evaluate((body) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const text: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !node.textContent?.trim() ||
        !parent ||
        parent.closest('script, style, noscript, template') ||
        getComputedStyle(parent).visibility !== 'visible'
      ) {
        continue;
      }
      range.selectNodeContents(node);
      if (range.getClientRects().length) text.push(node.textContent);
    }
    return text.join(' ');
  });
}

async function captureScreen(page: Page, width: number, theme: string) {
  const shellHeight = await page.locator('.studio-shell').evaluate((shell) => shell.clientHeight);
  await page.screenshot({
    path: resolve('qa/pack4/s9', `khata-${width}-${theme}.png`),
    fullPage: true,
    animations: 'disabled',
    // The shell scrolls inside the viewport. Expand it only for the capture to include the ledger.
    style: `
      .studio-viewport { height: auto !important; min-height: 100dvh; }
      .studio-shell { height: auto !important; min-height: ${shellHeight}px; }
      .studio-canvas { overflow-y: visible !important; }
      nextjs-portal { visibility: hidden !important; }
    `,
  });
}

test.describe('seeded owner', () => {
  // Matrix viewports share a sign-in so the login rate limit cannot hide screen failures.
  test.describe.configure({ mode: 'default', timeout: 90_000 });
  let ownerState: StorageState;

  test.beforeAll(async ({ browser, baseURL }) => {
    test.setTimeout(90_000);
    ownerState = await signIn(browser, baseURL, process.env.PHARMACY_E2E_ADMIN_EMAIL);
  });

  for (const [width, height] of widths) {
    for (const theme of themes) {
      test(`Khata at ${width}px in ${theme}`, async ({ browser, baseURL }) => {
        const context = await browser.newContext({
          baseURL,
          storageState: ownerState,
          viewport: { width, height },
          colorScheme: theme,
        });
        try {
          await context.addInitScript(
            ({ origin, theme }) => {
              if (location.origin === origin) localStorage.setItem('theme', theme);
            },
            { origin: new URL(route, baseURL).origin, theme }
          );
          const page = await context.newPage();
          const errors = browserErrors(page);
          const response = await page.goto(route);
          expect(response?.ok(), 'Khata document returned a successful response').toBe(true);
          await expect(page).toHaveURL(new URL(route, baseURL).href);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const main = page.getByRole('main');
          const action = main.getByRole('button', { name: 'Show branch', exact: true });
          await expect(action).toBeVisible();
          await expect(main.getByRole('combobox')).toHaveAttribute(
            'data-select-field-trigger',
            'true'
          );
          await expect(
            page
              .getByRole('button', { name: 'Open menu', exact: true })
              .or(page.getByRole('button', { name: 'Sell', exact: true }))
          ).toBeVisible();
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await captureScreen(page, width, theme);

          const h1 = page.locator('h1');
          await expect(h1).toHaveCount(1);
          await expect(h1).toHaveText(menuName);
          await expect(h1).toBeVisible();
          await expect
            .poll(() =>
              page.evaluate(() => {
                const root = document.documentElement;
                const canvas = document.querySelector('[data-slot="app-canvas"]')!;
                return Math.max(
                  root.scrollWidth - root.clientWidth,
                  document.body.scrollWidth - root.clientWidth,
                  canvas.scrollWidth - canvas.clientWidth
                );
              })
            )
            .toBeLessThanOrEqual(0);
          await expectNamedControls(page);
          await expectKeyboardAction(page, action);
          const rendered = await visibleCopy(page);
          for (const [kind, pattern] of Object.entries(internals)) {
            expect(
              rendered.match(pattern)?.[0],
              `Visible text must not expose an internal ${kind}`
            ).toBeUndefined();
          }
          await expectMenuHeading(page, h1);
          await page.waitForLoadState('networkidle');
          expect(errors, 'Console, page and request failures').toEqual([]);
        } finally {
          await context.close();
        }
      });
    }
  }
});

test('seeded cashier gets Khata or the standard Khata no-access state, never a page error', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const storageState = await signIn(browser, baseURL, PHARMACY_E2E.cashierEmail);
  const context = await browser.newContext({ baseURL, storageState });
  try {
    const page = await context.newPage();
    const errors = browserErrors(page);
    const response = await page.goto(route);
    expect(response?.ok()).toBe(true);
    await expect(page).toHaveURL(new URL(route, baseURL).href);
    const main = page.getByRole('main');
    const ledger = main.getByRole('button', { name: 'Show branch', exact: true });
    const denied = main.getByRole('heading', {
      name: 'This screen is not open to your role',
      exact: true,
    });
    await expect(ledger.or(denied)).toBeVisible();
    if (await denied.isVisible()) {
      await expect(main.getByRole('alert')).toHaveText(
        'You do not have access to Khata (who owes what). To get it, ask the owner.'
      );
    }
    await expect(main.getByRole('heading', { name: 'Khata unavailable', exact: true })).toHaveCount(
      0
    );
    await page.waitForLoadState('networkidle');
    expect(errors, 'Console, page and request failures').toEqual([]);
  } finally {
    await context.close();
  }
});
