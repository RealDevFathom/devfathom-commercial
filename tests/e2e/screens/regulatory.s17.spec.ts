import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

// Use the chromium-desktop project of the default config against the local seeded app.
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable seeded pharmacy workspace.');
test.describe.configure({ mode: 'default', timeout: 60_000 });

const screens = [
  {
    slug: 'regulatory',
    path: '/pharmacy/regulatory',
    menuName: 'Regulatory profile',
    headingDefect:
      'The Branch regulatory profile heading does not match the Regulatory profile menu.',
    action: 'Save this version',
  },
  {
    slug: 'fbr-tier-1',
    path: '/pharmacy/regulatory/fbr-tier-1',
    // The child route has no standalone menu item; its fresh-state entry is on the parent page.
    menuName: 'Take the self-check',
    headingDefect: 'The Am I Tier-1? heading does not match the Take the self-check entry.',
    action: 'Check and save',
  },
] as const;
type Screen = (typeof screens)[number];

const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const noAccess = 'This page is not available to you';
const errorHeading = /something went wrong|application error|internal server error|page not found/i;
const internalWords = [
  /\b(?:undefined|null|NaN)\b/,
  /\b[a-z][\w-]*(?::[a-z][\w-]*)+\b/,
  /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|c[a-z0-9]{24}|[a-z][a-z0-9]*_(?:[a-z0-9]+_)*e2e(?:_[a-z0-9]+)*|[A-Z0-9]{26})\b/i,
  /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|UNSURE|YES|NO|PROVISIONAL|CONFIRMED|RETIRED|PUBLISHED|DRAFT|REGISTERED|UNREGISTERED|EXEMPT|UNCONFIRMED|RETAIL|WHOLESALE)\b/,
  /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[^\s]*|\d{1,2}:\d{2}(?::\d{2})?\s*(?:[AP]M\s*)?(?:UTC\b|GMT\b|Z\b))/i,
];

function localOrigin(baseURL: string | undefined) {
  if (!baseURL) throw new Error('Run S17 against the local seeded app using the default config.');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', 'www.localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('S17 only signs in to a disposable loopback workspace.');
  }
  return url.origin;
}

async function localContext(browser: Browser, baseURL: string | undefined) {
  const origin = localOrigin(baseURL);
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block' });
  // Do not contact integrations or follow unexpected requests outside this local seed.
  await context.route(
    (url) => url.origin !== origin,
    (route) => route.abort()
  );
  return context;
}

async function signIn(context: BrowserContext, email: string | undefined) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set the synthetic pharmacy seed credentials.');
  const page = await context.newPage();
  try {
    const landing = email === PHARMACY_E2E.cashierEmail ? '/pharmacy/counter' : '/pharmacy';
    await page.goto(`/login?callbackUrl=${encodeURIComponent(landing)}`);
    const passwordField = page.getByLabel('Password', { exact: true });
    // The password toggle confirms the credentials form has hydrated.
    await expect(async () => {
      if ((await passwordField.getAttribute('type')) === 'password') {
        await page.getByRole('button', { name: 'Show password' }).click();
      }
      await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 500 });
    }).toPass({ timeout: 15_000 });
    await page.getByLabel('Email', { exact: true }).fill(email);
    await passwordField.fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === landing, { timeout: 30_000 });
  } finally {
    await page.close();
  }
}

async function setTheme(context: BrowserContext, theme: (typeof themes)[number]) {
  await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
}

async function openScreen(page: Page, screen: Screen) {
  const response = await page.goto(screen.path);
  await expect(page).toHaveURL((url) => url.pathname === screen.path);
  expect(response?.ok()).toBe(true);
  return page.getByRole('main');
}

function watchLoad(page: Page, screen: Screen) {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('requestfailed', (request) => {
    const path = new URL(request.url()).pathname;
    const failure = request.failure()?.errorText;
    // The router cancels speculative fetches for other destinations. Those aren't page-load requests.
    if (
      failure === 'net::ERR_ABORTED' &&
      request.headers()['next-router-prefetch'] === '1' &&
      path !== screen.path
    ) {
      return;
    }
    errors.push(`${request.method()} ${path}: ${failure}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  return errors;
}

async function assertNames(page: Page) {
  const controls = page
    .getByRole('button')
    .or(page.getByRole('link'))
    .or(
      page.locator(
        ':is(input:not([type="hidden"]), textarea, select, [contenteditable="true"]):visible:not([aria-hidden="true"], [aria-hidden="true"] *, [inert] *)'
      )
    )
    .or(page.getByRole('combobox'))
    .or(page.getByRole('checkbox'))
    .or(page.getByRole('radio'))
    .or(page.getByRole('switch'))
    .or(page.getByRole('textbox'))
    .or(page.getByRole('spinbutton'))
    .or(page.getByRole('slider'))
    .or(page.getByRole('listbox'));
  for (const control of await controls.all()) {
    await expect.soft(control).toHaveAccessibleName(/\S/, { timeout: 750 });
  }
}

async function assertTabReaches(page: Page, action: Locator) {
  const resting = await action.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.boxShadow, style.borderColor, style.outline];
  });
  const possibleStops = await page
    .locator('a, button, input, select, textarea, [tabindex]')
    .count();
  for (let step = 0; step < possibleStops; step++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((element) => element === document.activeElement)) break;
  }
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport();
  await expect
    .poll(() =>
      action.evaluate((element, unfocused) => {
        const css = getComputedStyle(element);
        const hasOutline = css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0;
        const hasNewShadow = css.boxShadow !== 'none' && css.boxShadow !== unfocused[0];
        return (
          element.matches(':focus-visible') &&
          (hasOutline || hasNewShadow || css.borderColor !== unfocused[1])
        );
      }, resting)
    )
    .toBe(true);
  await page.keyboard.press('Tab');
  await expect(action).not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(action).toBeFocused();
}

async function assertUserFacingCopy(page: Page) {
  const text = await page.locator('body').evaluate((body) => {
    // Read rendered copy without treating CSS uppercase typography as an enum.
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const copy: string[] = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!parent || parent.closest('script, style, noscript, template, select, [hidden]'))
        continue;
      const range = new Range();
      range.selectNodeContents(node);
      if (range.getClientRects().length && getComputedStyle(parent).visibility === 'visible') {
        copy.push(node.textContent ?? '');
      }
    }
    for (const field of body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input:not([type="hidden"], [type="checkbox"], [type="radio"]), textarea'
    )) {
      // Studio Select form bridges carry machine values but are clipped and hidden.
      if (
        !field.closest('[aria-hidden="true"], [hidden]') &&
        field.getClientRects().length &&
        getComputedStyle(field).visibility === 'visible'
      ) {
        copy.push(field.value || field.placeholder);
      }
    }
    return copy.join(' ');
  });
  for (const internal of internalWords) {
    expect
      .soft(text.match(internal)?.[0], 'Internal text must not reach the screen')
      .toBeUndefined();
  }
}

test.describe('seeded owner', () => {
  let ownerState: Awaited<ReturnType<BrowserContext['storageState']>>;

  test.beforeAll(async ({ browser }, testInfo) => {
    const context = await localContext(browser, testInfo.project.use.baseURL);
    try {
      await signIn(context, process.env.PHARMACY_E2E_ADMIN_EMAIL);
      ownerState = await context.storageState();
    } finally {
      await context.close();
    }
  });

  for (const screen of screens) {
    for (const width of widths) {
      for (const theme of themes) {
        test(`${screen.slug} at ${width}px in ${theme}`, async ({ browser, baseURL }) => {
          const context = await localContext(browser, baseURL);
          try {
            await context.addCookies(ownerState.cookies);
            await setTheme(context, theme);
            const page = await context.newPage();
            await page.setViewportSize({ width, height: 900 });
            await page.emulateMedia({ colorScheme: theme });
            const errors = watchLoad(page, screen);
            const main = await openScreen(page, screen);
            const action = main.getByRole('button', { name: screen.action, exact: true });
            await expect(action).toBeVisible();
            await expect(action).toBeEnabled();
            if (screen.slug === 'regulatory') {
              await expect(
                main.getByRole('button', { name: 'Add window', exact: true })
              ).toBeEnabled();
            }
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            await page.evaluate(() => document.fonts.ready);
            // Finish loading before screenshot layout changes or keyboard focus can cancel a link prefetch.
            await page.waitForLoadState('networkidle');
            expect.soft(errors, 'Console and request failures during page load').toEqual([]);

            // The Studio canvas scrolls within the viewport; expand only for the capture.
            await page.screenshot({
              path: `qa/pack4/s17/${screen.slug}-${width}-${theme}.png`,
              fullPage: true,
              animations: 'disabled',
              style: `
                .studio-viewport, .studio-shell { height: auto !important; min-height: 100dvh; }
                .studio-viewport, .studio-shell, [data-slot="app-canvas"] { overflow: visible !important; }
              `,
            });

            await expect.soft(page.locator('h1')).toHaveCount(1);
            expect
              .soft(
                await page.evaluate(() =>
                  [document.documentElement, document.body, document.querySelector('main')!]
                    .map((element) => ({
                      name: element.tagName,
                      overflow: element.scrollWidth - element.clientWidth,
                    }))
                    .filter(({ overflow }) => overflow > 0)
                ),
                'Only bounded content such as tables may overflow horizontally'
              )
              .toEqual([]);
            await assertNames(page);
            await assertUserFacingCopy(page);
            await assertTabReaches(page, action);
          } finally {
            await context.close();
          }
        });
      }
    }

    test(`${screen.slug} heading matches its navigation label throughout the matrix`, async ({
      browser,
      baseURL,
    }) => {
      const headings: Record<string, string> = {};
      for (const theme of themes) {
        const context = await localContext(browser, baseURL);
        try {
          await context.addCookies(ownerState.cookies);
          await setTheme(context, theme);
          const page = await context.newPage();
          await page.emulateMedia({ colorScheme: theme });
          await openScreen(page, screen);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          for (const width of widths) {
            await page.setViewportSize({ width, height: 900 });
            const heading = page.locator('h1');
            await expect(heading).toHaveCount(1);
            headings[`${width}px ${theme}`] = (await heading.innerText()).trim();
          }
        } finally {
          await context.close();
        }
      }
      // The shipped H1 and navigation label disagree; only the title comparison is expected to fail.
      test.fail(true, screen.headingDefect);
      expect(headings).toEqual(
        Object.fromEntries(
          themes.flatMap((theme) => widths.map((width) => [`${width}px ${theme}`, screen.menuName]))
        )
      );
    });
  }
});

test('seeded cashier sees the screen or its standard no-access state on both routes', async ({
  browser,
  baseURL,
}) => {
  const context = await localContext(browser, baseURL);
  try {
    await signIn(context, PHARMACY_E2E.cashierEmail);
    for (const screen of screens) {
      await test.step(screen.slug, async () => {
        const page = await context.newPage();
        try {
          const errors = watchLoad(page, screen);
          const main = await openScreen(page, screen);
          const action = main.getByRole('button', { name: screen.action, exact: true });
          const denied = main.getByRole('heading', { name: noAccess, level: 2, exact: true });
          await expect(action.or(denied)).toBeVisible();
          await expect(page.getByRole('heading', { name: errorHeading })).toHaveCount(0);
          await page.waitForLoadState('networkidle');
          expect(errors, 'Cashier route must not produce console or request errors').toEqual([]);
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await context.close();
  }
});
