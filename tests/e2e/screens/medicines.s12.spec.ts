import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import path from 'node:path';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed');

const viewports = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
] as const;
const themes = ['light', 'dark'] as const;

// Downloading the template starts both import flows on the unassigned-branch seed.
const screens = [
  {
    slug: 'catalog',
    route: '/pharmacy/medicines',
    heading: 'Medicine catalog',
    ready: 'Source and branch',
    action: 'Download CSV template',
    denied: 'You cannot open the medicine catalog',
  },
  {
    slug: 'staged',
    route: '/pharmacy/medicines/staged',
    heading: 'Staged medicines',
    ready: 'Source and branch',
    action: 'Download CSV template',
    denied: 'You cannot open the staged medicine list',
  },
  {
    slug: 'prices',
    route: '/pharmacy/medicines/prices',
    heading: 'Price intelligence',
    ready: 'Current organization pack prices',
    action: 'Export CSV',
    denied: 'You cannot open price notices',
  },
] as const;
type Screen = (typeof screens)[number];

// Both child pages inherit the Medicine catalog entry (they have no separate menu entries).
const menuName = 'Medicine catalog';
const internalText =
  /\b(?:undefined|null|NaN|[A-Z]+(?:_[A-Z0-9]+)+|ADMIN|MEMBER|DRAFT|BOX|STRIP|UNIT|BOTTLE|REGISTERED)\b|\b[a-z][a-z-]*:[a-z][a-z-]+\b|\b(?:c[a-z0-9]{24}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z]+(?:_[a-z]+)*_pharmacy_counter_e2e(?:_[a-z0-9]+)*|[0-9A-HJKMNP-TV-Z]{26})\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\s*(?:UTC|GMT|Z)\b/g;

async function signIn(browser: Browser, baseURL: string | undefined, actor: 'owner' | 'cashier') {
  const email =
    actor === 'owner' ? process.env.PHARMACY_E2E_ADMIN_EMAIL : PHARMACY_E2E.cashierEmail;
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!baseURL || !email || !password) {
    throw new Error('Use the seeded pharmacy base URL and PHARMACY_E2E_ADMIN credentials.');
  }
  const host = new URL(baseURL).hostname;
  if (
    host !== '127.0.0.1' &&
    host !== '[::1]' &&
    host !== 'localhost' &&
    !host.endsWith('.localhost')
  ) {
    throw new Error('S12 signs in only against a local disposable pharmacy workspace.');
  }
  const context = await browser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    await page.goto('/login');
    // Toggling the password input verifies hydration before submitting the form.
    const input = page.locator('input[name="password"]');
    await expect(async () => {
      if ((await input.getAttribute('type')) === 'password') {
        await page.getByRole('button', { name: 'Show password' }).click();
      }
      await expect(input).toHaveAttribute('type', 'text', { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await page.getByLabel('Email').fill(email);
    await input.fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL((url) => /^\/(dashboard|pharmacy)(?:\/|$)/.test(url.pathname), {
      timeout: 60_000,
    });
    await expect(
      page.getByRole('heading', {
        level: 1,
        name: actor === 'owner' ? 'Owner command centre' : 'Your work today',
      })
    ).toBeVisible();
    return await context.storageState();
  } finally {
    await context.close();
  }
}

function monitor(page: Page) {
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  const batches: Promise<void>[] = [];
  page.on('pageerror', (error) => consoleErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
    const pathname = new URL(response.url()).pathname;
    if (response.status() === 207 && pathname.startsWith('/api/trpc/')) {
      const procedures = pathname.slice('/api/trpc/'.length).split(',');
      batches.push(
        response
          .json()
          .then((body: { error?: { json?: { data?: { code?: string } } } }[]) => {
            body.forEach((result, index) => {
              if (result.error) {
                failedRequests.push(
                  `207 ${procedures[index]}: ${result.error.json?.data?.code ?? 'unknown error'}`
                );
              }
            });
          })
          .catch(() => {
            failedRequests.push(`207 ${pathname}: unreadable batch response`);
          })
      );
    }
  });
  return { consoleErrors, failedRequests, settle: () => Promise.all(batches) };
}

async function open(page: Page, screen: Screen) {
  const response = await page.goto(screen.route);
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL((url) => url.pathname === screen.route);
  await expect(page.locator('main')).toBeVisible();
  return page.locator('main');
}

async function accessibleNames(page: Page) {
  const controls = page
    .getByRole('button')
    .or(page.getByRole('link'))
    .or(page.getByRole('textbox'))
    .or(page.getByRole('searchbox'))
    .or(page.getByRole('combobox'))
    .or(page.getByRole('listbox'))
    .or(page.getByRole('checkbox'))
    .or(page.getByRole('radio'))
    .or(page.getByRole('spinbutton'))
    .or(page.getByRole('slider'))
    .or(page.getByRole('switch'))
    .or(page.locator('input[type="file"]:visible, input[type="password"]:visible'));
  for (const control of await controls.all()) {
    const markup = await control.evaluate((node) => node.getAttribute('name') ?? node.tagName);
    await expect.soft(control, `Accessible name on ${markup}`).toHaveAccessibleName(/\S/, {
      timeout: 1_000,
    });
  }
}

async function tabToAction(page: Page, screen: Screen) {
  const action = page.getByRole('main').getByRole('button', { name: screen.action, exact: true });
  await expect.soft(action).toBeEnabled({ timeout: 2_000 });
  if (!(await action.isEnabled({ timeout: 250 }).catch(() => false))) return;
  const presentation = () =>
    action.evaluate((node) => {
      const { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor } =
        getComputedStyle(node);
      return { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor };
    });
  const before = await presentation();
  // Walk the real document tab order. Revisiting an element before the action means a cycle.
  const seen = new Set<number>();
  for (let index = 0; index < 160; index++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((node) => node === document.activeElement)) break;
    const identity = await page.evaluate(() =>
      Array.from(document.querySelectorAll('*')).indexOf(document.activeElement!)
    );
    expect(seen.has(identity), 'Tab cycled before reaching the main action').toBe(false);
    seen.add(identity);
  }
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport();
  await expect(action).toHaveCSS('visibility', 'visible');
  expect(await action.evaluate((node) => node.matches(':focus-visible'))).toBe(true);
  await expect
    .poll(presentation, { message: 'Keyboard focus must change visible styling' })
    .not.toEqual(before);
}

const matrix = viewports.flatMap((viewport) => themes.map((theme) => ({ viewport, theme })));

async function ownerScreen(
  browser: Browser,
  baseURL: string | undefined,
  storageState: Awaited<ReturnType<BrowserContext['storageState']>>,
  screen: Screen,
  { viewport, theme }: (typeof matrix)[number],
  check: (page: Page, events: ReturnType<typeof monitor>) => Promise<void>
) {
  const context = await browser.newContext({ baseURL, storageState, viewport, colorScheme: theme });
  try {
    await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
    const page = await context.newPage();
    const events = monitor(page);
    const main = await open(page, screen);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const ready = main.getByRole('heading', { name: screen.ready, exact: true });
    const denied = main.getByRole('heading', { name: screen.denied, exact: true });
    await expect(ready.or(denied)).toBeVisible();
    if (screen.slug === 'catalog') {
      // These independent client queries can begin after the server-rendered branch card appears.
      await expect(main.getByText(/Loading catalog edits|Checking catalog permission/)).toHaveCount(
        0
      );
    }
    // The shell and prices page fetch after hydration; include those requests in the review.
    await page.waitForLoadState('networkidle');
    await events.settle();
    await check(page, events);
  } finally {
    await context.close();
  }
}

async function capture(page: Page, screen: Screen, { viewport, theme }: (typeof matrix)[number]) {
  const canvasScrolls = await page
    .locator('main')
    .evaluate((node) => node.scrollHeight > node.clientHeight);
  await page.screenshot({
    path: path.join('qa', 'pack4', 's12', `${screen.slug}-${viewport.width}-${theme}.png`),
    fullPage: true,
    animations: 'disabled',
    caret: 'initial',
    // The Studio canvas is a nested scroller. Unclip it only for the evidence image.
    style: `nextjs-portal { display: none !important }
      ${canvasScrolls ? '.studio-viewport, .studio-shell { height: auto !important }' : ''}`,
  });
}

test.describe('Medicine screens on a fresh pharmacy seed', () => {
  test.describe.configure({ mode: 'default' });
  let owner: Awaited<ReturnType<BrowserContext['storageState']>>;

  test.beforeAll(async ({ browser, baseURL }) => {
    test.setTimeout(120_000);
    owner = await signIn(browser, baseURL, 'owner');
  });

  for (const screen of screens) {
    for (const settings of matrix) {
      const { viewport, theme } = settings;
      test(`${screen.slug} at ${viewport.width} in ${theme}`, async ({ browser, baseURL }) => {
        test.setTimeout(90_000);
        await ownerScreen(browser, baseURL, owner, screen, settings, async (page, events) => {
          await capture(page, screen, settings);

          await expect.soft(page.locator('h1')).toHaveCount(1);
          expect
            .soft(
              await page.locator('main').evaluate((canvas) => {
                const doc = document.documentElement;
                return {
                  document: doc.scrollWidth - doc.clientWidth,
                  canvas: canvas.scrollWidth - canvas.clientWidth,
                };
              }),
              'Horizontal overflow in the document or Studio canvas'
            )
            .toEqual({ document: 0, canvas: 0 });
          await accessibleNames(page);
          expect
            .soft(
              (await page.locator('body').innerText()).match(internalText) ?? [],
              'Internal text visible to the user'
            )
            .toEqual([]);
          if (screen.slug !== 'prices') {
            expect.soft(events.consoleErrors, 'Browser console errors').toEqual([]);
            if (screen.slug === 'staged') {
              expect.soft(events.failedRequests, 'Failed browser requests').toEqual([]);
            }
            await tabToAction(page, screen);
          }
        });
      });
    }

    test(`${screen.slug} H1 matches its menu name at every size and theme`, async ({
      browser,
      baseURL,
    }) => {
      test.setTimeout(120_000);
      for (const settings of matrix) {
        await ownerScreen(browser, baseURL, owner, screen, settings, async (page) => {
          // The staged and prices routes' H1s still differ from the shared Medicine catalog menu entry.
          test.fail(screen.slug !== 'catalog');
          await expect
            .soft(page.locator('h1'), `${settings.viewport.width} ${settings.theme}`)
            .toHaveText(menuName, { timeout: 1_000 });
        });
      }
    });
  }

  test('catalogue client requests succeed at every size and theme', async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    for (const settings of matrix) {
      await ownerScreen(browser, baseURL, owner, screens[0], settings, async (_page, events) => {
        // The seeded owner is refused by both the catalogue queue and connector proposal queries.
        test.fail();
        expect.soft(events.failedRequests, 'Failed browser requests').toEqual([]);
      });
    }
  });

  test('price intelligence loads cleanly and Tab reaches the export action', async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const screen = screens[2];
    for (const settings of matrix) {
      await ownerScreen(browser, baseURL, owner, screen, settings, async (page, events) => {
        // The seeded owner gets a 403 from price notices, so Export CSV never renders.
        test.fail();
        expect.soft(events.consoleErrors, 'Browser console errors').toEqual([]);
        expect.soft(events.failedRequests, 'Failed browser requests').toEqual([]);
        await tabToAction(page, screen);
      });
    }
  });
});

test('cashier opens each screen or sees its explicit permission-required view', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const storageState = await signIn(browser, baseURL, 'cashier');
  const context = await browser.newContext({ baseURL, storageState });
  try {
    for (const screen of screens) {
      await test.step(screen.route, async () => {
        const page = await context.newPage();
        const { consoleErrors, failedRequests, settle } = monitor(page);
        try {
          const main = await open(page, screen);
          const heading = main.getByRole('heading', { name: screen.heading, level: 1 });
          const ready = main.getByRole('heading', { name: screen.ready, exact: true });
          const denied = main.getByRole('heading', { name: screen.denied, exact: true });
          await expect(ready.or(denied)).toBeVisible();
          await page.waitForLoadState('networkidle');
          await settle();
          if (!(await denied.isVisible())) await expect(heading).toBeVisible();
          // An explicit permission card may be backed by an expected client 403.
          if (await denied.isVisible()) {
            const priceRefusal =
              /^403 https?:\/\/[^/]+\/api\/trpc\/pharmacyMedicine\.priceNotices(?:\?|$)/;
            const expectedPriceRefusal =
              screen.slug === 'prices' &&
              failedRequests.length === 1 &&
              priceRefusal.test(failedRequests[0]!);
            expect(expectedPriceRefusal ? [] : failedRequests).toEqual([]);
            expect(
              consoleErrors.filter(
                (error) =>
                  !(
                    expectedPriceRefusal &&
                    /^Failed to load resource: the server responded with a status of 403 \(Forbidden\)$/.test(
                      error
                    )
                  )
              )
            ).toEqual([]);
          } else {
            expect(failedRequests).toEqual([]);
            expect(consoleErrors).toEqual([]);
          }
          await expect(
            main.getByRole('heading', { name: /something went wrong|unavailable/i })
          ).toHaveCount(0);
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await context.close();
  }
});
