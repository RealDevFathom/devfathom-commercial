import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import path from 'node:path';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the isolated pharmacy E2E seed.');
test.skip(({ isMobile }) => Boolean(isMobile), 'This spec owns its viewport and theme matrix.');
test.describe.configure({ mode: 'default', timeout: 120_000 });

const screens = [
  {
    slug: 'orders',
    route: '/pharmacy/orders',
    menuName: 'Customer orders',
    loaded: 'Orderable pharmacy catalogue',
    keyboard: (page: Page) =>
      page
        .getByRole('article')
        .filter({ has: page.getByText(PHARMACY_E2E.medicines.otc.brandName, { exact: true }) })
        .getByRole('button', { name: 'Add', exact: true }),
  },
  {
    slug: 'refills',
    route: '/pharmacy/orders/refills',
    menuName: 'Refill program',
    loaded: 'New refill subscription',
    keyboard: (page: Page) =>
      page.getByRole('button', { name: 'Open due cycles now', exact: true }),
  },
] as const;

type Screen = (typeof screens)[number];
const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const packCodes = /\b(?:BOX|BOTTLE|STRIP|UNIT|BLISTER|SACHET|CARTON)\b/g;

// These are product enum values, not uppercase UI labels such as OTC, PIN or PKR.
const internalText = [
  /\b(?:pharmacy|platform|restaurant|organization):[a-z][\w-]*\b/,
  /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|\b(?:c[a-z0-9]{24}|(?:org|user|branch|cust|sub|pba|lot|med|perm|role)_[a-z0-9_]{8,})\b/i,
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:[A-Z]{2,}(?:_[A-Z0-9]{2,})+|ACTIVE|PAUSED|CANCELLED|PROPOSED|ACCEPTED|PACKED|READY|DISPATCHED|COMPLETED|EXPIRED|COLLECT|DELIVER|PREPAY|KHATA|CASH|CARD|WALLET|CREDIT)\b/,
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[^\s]*Z\b|\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?(?:AM|PM))?\s?(?:UTC|GMT|Z|\+00:00)\b/i,
];

const errorCopy =
  /Something went wrong|temporarily unavailable|could not be loaded|failed to load|couldn[’']t load/i;
const noAccessCopy = /This module is not enabled|Your role cannot manage refill subscriptions/;

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  expect(password, 'seeded pharmacy password is configured').toBeTruthy();
  await page.goto('/login');

  // Prove the sign-in form has hydrated without entering a password in a revealed field.
  const showPassword = page.getByRole('button', { name: 'Show password' });
  const hidePassword = page.getByRole('button', { name: 'Hide password' });
  await expect(async () => {
    if (await showPassword.isVisible()) await showPassword.click();
    await expect(hidePassword).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await hidePassword.click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'password');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const heading = page.getByRole('heading', {
    level: 1,
    name: email === PHARMACY_E2E.cashierEmail ? 'Your work today' : 'Owner command centre',
    exact: true,
  });
  await expect(heading.or(chooser)).toBeVisible({ timeout: 75_000 });
  if (await chooser.isVisible()) await chooser.click();
  await expect(page).toHaveURL(/\/dashboard(?:[?#].*)?$/);
  await expect(heading).toBeVisible();
}

async function session(browser: Browser, baseURL: string | undefined, email: string) {
  const context = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
  try {
    await signIn(await context.newPage(), email);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

function loadDiagnostics(page: Page) {
  const errors: string[] = [];
  const failed: string[] = [];
  const resource = (request: { method(): string; url(): string }) =>
    `${request.method()} ${new URL(request.url()).pathname}`;
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('requestfailed', (request) =>
    failed.push(`${resource(request)}: ${request.failure()?.errorText}`)
  );
  page.on('response', (response) => {
    if (response.status() >= 400)
      failed.push(`${resource(response.request())}: ${response.status()}`);
  });
  return { errors, failed };
}

async function loadScreen(page: Page, screen: Screen) {
  const response = await page.goto(screen.route);
  expect(response?.status(), 'screen returns a successful document').toBe(200);
  await expect(page).toHaveURL((url) => url.pathname === screen.route);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function assertNoOverflow(page: Page) {
  const overflow = await page.evaluate(() =>
    [document.documentElement, document.body, document.querySelector('main')!].map((element) => ({
      element: element.tagName,
      overflow: Math.max(0, element.scrollWidth - element.clientWidth),
    }))
  );
  for (const { element, overflow: pixels } of overflow) {
    expect.soft(pixels, `${element} has no horizontal overflow`).toBe(0);
  }
}

async function assertNamedControls(page: Page) {
  const controls = page
    .locator(
      'button, a[href], input:not([type="hidden"]), select, textarea, ' +
        '[contenteditable="true"], [role="button"], [role="link"], [role="textbox"], ' +
        '[role="searchbox"], [role="combobox"], [role="listbox"], [role="checkbox"], ' +
        '[role="radio"], [role="switch"], [role="slider"], [role="spinbutton"]'
    )
    .filter({ visible: true });
  for (const control of await controls.all()) {
    // Skip the noninteractive SelectField form bridge and Base UI's hidden input.
    if (
      await control.evaluate((element) =>
        element.matches(
          'select[data-slot="select-native-control"][aria-hidden="true"], ' +
            'input[id^="base-ui-"][id$="-hidden-input"][aria-hidden="true"][tabindex="-1"]'
        )
      )
    )
      continue;
    const description = await control.evaluate((element) =>
      [element.tagName, element.id, element.getAttribute('type')].filter(Boolean).join(' ')
    );
    await expect.soft(control, `${description} has an accessible name`).toHaveAccessibleName(/\S/);
  }
}

async function focusAppearance(action: Locator) {
  return action.evaluate((element) => {
    const style = getComputedStyle(element);
    const outline =
      style.outlineStyle === 'none' || style.outlineWidth === '0px'
        ? ''
        : [style.outlineStyle, style.outlineWidth, style.outlineColor].join(' ');
    return [outline, style.boxShadow, style.borderColor, style.backgroundColor];
  });
}

async function assertKeyboardAction(page: Page, action: Locator) {
  await expect(action).toBeEnabled();
  const baseline = await focusAppearance(action);
  const visited = new Set<number>();
  for (let step = 0; step < 100; step++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((element) => document.activeElement === element)) break;
    const index = await page.evaluate(() =>
      Array.from(document.querySelectorAll('*')).indexOf(document.activeElement!)
    );
    if (visited.has(index)) break;
    visited.add(index);
  }
  await expect.soft(action, 'Tab reaches the main action without cycling').toBeFocused();
  await expect.soft(action, 'focused action is visible in the viewport').toBeInViewport();
  expect.soft(await action.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  await expect
    .configure({ soft: true })
    .poll(() => focusAppearance(action), {
      message: 'focus visibly changes the action',
    })
    .not.toEqual(baseline);
}

async function assertNoInternalText(page: Page) {
  // Inspect rendered page text, not control values, attributes or hidden option markup.
  const text = await page.locator('body').innerText();
  for (const pattern of internalText) {
    expect
      .soft(text.match(pattern)?.[0], `no visible internal text matching ${pattern}`)
      .toBeUndefined();
  }
}

async function inMatrixContext(
  browser: Browser,
  baseURL: string | undefined,
  storageState: Awaited<ReturnType<typeof session>>,
  width: number,
  theme: (typeof themes)[number],
  run: (page: Page) => Promise<void>
) {
  const context = await browser.newContext({
    baseURL,
    storageState,
    viewport: { width, height: 900 },
    colorScheme: theme,
    reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
  });
  try {
    await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

test.describe('Orders screen matrix as seeded owner', () => {
  let owner: Awaited<ReturnType<typeof session>>;
  test.beforeAll(async ({ browser, baseURL }) => {
    const email = process.env.PHARMACY_E2E_ADMIN_EMAIL;
    expect(email, 'seeded pharmacy owner email is configured').toBeTruthy();
    owner = await session(browser, baseURL, email!);
  });

  for (const screen of screens) {
    for (const width of widths) {
      for (const theme of themes) {
        test(`${screen.slug} at ${width}px in ${theme}`, async ({ browser, baseURL }) => {
          await inMatrixContext(browser, baseURL, owner, width, theme, async (page) => {
            const diagnostics = loadDiagnostics(page);
            await loadScreen(page, screen);
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            // Hydration can start the ordering queries after the first network idle.
            await expect(screen.keyboard(page)).toBeEnabled({ timeout: 15_000 });
            if (screen.slug === 'refills') {
              await expect(
                page.getByText('No refill subscriptions at this branch yet.', { exact: false })
              ).toBeVisible({ timeout: 15_000 });
              await expect(
                page.getByRole('combobox', { name: 'Item and pack', exact: true })
              ).toContainText('Choose an item', { timeout: 15_000 });
            }
            await page.waitForLoadState('networkidle');

            // Uncap the vertical canvas for a full-page capture, without changing
            // the responsive viewport used for the assertions.
            await page.screenshot({
              path: path.resolve('qa/pack4/s13', `${screen.slug}-${width}-${theme}.png`),
              fullPage: true,
              animations: 'disabled',
              caret: 'initial',
              style: `
                .studio-viewport, .studio-shell { height: auto !important; min-height: 100dvh; }
                [data-slot="app-canvas"] { overflow: visible !important; }
                nextjs-portal { display: none !important; }
              `,
            });

            await expect.soft(page.locator('h1')).toHaveCount(1);
            await expect.soft(page.locator('h1')).toHaveText(screen.menuName);
            await expect
              .soft(page.getByRole('heading', { name: screen.loaded, exact: true }))
              .toBeVisible();
            await expect.soft(page.getByRole('main').getByText(errorCopy)).toHaveCount(0);
            await assertNoOverflow(page);
            await assertNamedControls(page);
            await assertNoInternalText(page);
            await assertKeyboardAction(page, screen.keyboard(page));
            expect.soft(diagnostics.errors, 'no console errors or page exceptions').toEqual([]);
            expect.soft(diagnostics.failed, 'no failed requests or HTTP errors').toEqual([]);
          });
        });
      }
    }
  }

  for (const screen of screens) {
    test(`${screen.slug} does not show raw pack codes at any width or theme`, async ({
      browser,
      baseURL,
    }) => {
      const leaks: { width: number; theme: string; codes: string[] }[] = [];
      for (const width of widths) {
        for (const theme of themes) {
          await inMatrixContext(browser, baseURL, owner, width, theme, async (page) => {
            await loadScreen(page, screen);
            await expect(screen.keyboard(page)).toBeVisible();
            let visibleText: string;
            if (screen.slug === 'refills') {
              await page.getByRole('combobox', { name: 'Item and pack', exact: true }).click();
              const options = page.getByRole('listbox');
              await expect(
                options.getByRole('option', { name: /Fathomol E2E.*Tablet/ }).first()
              ).toBeVisible();
              visibleText = await options.innerText();
            } else {
              visibleText = await page.getByRole('main').innerText();
            }
            const codes = visibleText.match(packCodes);
            if (codes) leaks.push({ width, theme, codes: [...new Set(codes)] });
          });
        }
      }
      // The catalogue and refill selector expose stored pack-level codes as labels.
      test.fail();
      expect(leaks).toEqual([]);
    });
  }

  test('375px catalogue search does not overlap the storefront label', async ({
    browser,
    baseURL,
  }) => {
    const overlaps: string[] = [];
    for (const theme of themes) {
      await inMatrixContext(browser, baseURL, owner, 375, theme, async (page) => {
        await loadScreen(page, screens[0]);
        const label = await page.getByText('Storefront', { exact: true }).boundingBox();
        const search = await page
          .getByRole('textbox', { name: 'Search catalogue', exact: true })
          .boundingBox();
        expect(label).not.toBeNull();
        expect(search).not.toBeNull();
        if (
          label!.x < search!.x + search!.width &&
          label!.x + label!.width > search!.x &&
          label!.y < search!.y + search!.height &&
          label!.y + label!.height > search!.y
        ) {
          overlaps.push(theme);
        }
      });
    }
    // The fixed catalogue search width makes it overlap the storefront label at 375px.
    test.fail();
    expect(overlaps).toEqual([]);
  });
});

test('seeded cashier gets each orders screen or the standard no-access state', async ({ page }) => {
  await signIn(page, PHARMACY_E2E.cashierEmail);
  for (const screen of screens) {
    await test.step(screen.route, async () => {
      const diagnostics = loadDiagnostics(page);
      await loadScreen(page, screen);
      const main = page.getByRole('main');
      const denied = main.getByText(noAccessCopy);
      if (await denied.isVisible()) {
        await expect(denied).toBeVisible();
      } else {
        await expect(
          main.getByRole('heading', { name: screen.menuName, level: 1, exact: true })
        ).toBeVisible();
        await expect(main.getByRole('heading', { name: screen.loaded, exact: true })).toBeVisible();
      }
      await expect(main.getByText(errorCopy)).toHaveCount(0);
      expect(diagnostics.errors).toEqual([]);
      expect(diagnostics.failed).toEqual([]);
    });
  }
});
