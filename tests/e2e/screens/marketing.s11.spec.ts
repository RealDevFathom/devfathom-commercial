import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { moduleDefinitionForKey } from '../../../src/lib/module-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser seed.');

// Prepare pharmacy_s11_e2e with scripts/seed-pharmacy-e2e.ts and run against a
// loopback app using the root Playwright config.

const route = '/pharmacy/marketing';
const menuName = 'Marketing & growth';
const widths = [375, 768, 1024, 1440];
const themes = ['light', 'dark'] as const;
const height = 900;

test.use({ isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
test.describe.configure({ mode: 'default', timeout: 120_000 });

test.beforeAll(async ({ baseURL }) => {
  if (
    !baseURL ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL) ||
    process.env.STAGING_DEMO_SEED === '1'
  ) {
    throw new Error('S11 requires an explicit loopback app and cannot use the staging seed.');
  }
  const database = new URL(resolvePharmacyE2eDatabaseUrl());
  if (
    database.hostname !== '127.0.0.1' ||
    database.pathname !== '/pharmacy_s11_e2e' ||
    database.search
  ) {
    throw new Error('S11 requires a dedicated loopback pharmacy_s11_e2e database.');
  }

  // The ordinary counter seed is intentionally unlicensed for CRM. Add only the module
  // to its disposable package, using the same platform fixture scope as that seed.
  const definition = moduleDefinitionForKey('pharmacy-crm');
  if (!definition) throw new Error('Missing Pharmacy CRM module definition.');
  const db = new Client({ connectionString: database.href });
  await db.connect();
  try {
    const {
      rows: [role],
    } = await db.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
    if (!role || role.rolsuper || role.rolbypassrls) {
      throw new Error('S11 requires a NOSUPERUSER NOBYPASSRLS runtime role.');
    }
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    await db.query(
      `INSERT INTO platform_modules
         (id, key, name, category, "routePrefix", band, vertical, "updatedAt")
       VALUES ('module_pharmacy_s11_e2e', $1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (key) DO NOTHING`,
      [
        definition.key,
        definition.name,
        definition.category,
        definition.routePrefix,
        definition.band,
        definition.vertical,
      ]
    );
    await db.query(
      `INSERT INTO platform_package_modules (id, "packageId", "moduleId", enabled)
       SELECT 'package_module_pharmacy_s11_e2e', $1, id, true FROM platform_modules WHERE key = $2
       ON CONFLICT ("packageId", "moduleId") DO NOTHING`,
      [PHARMACY_E2E.packageId, definition.key]
    );
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
});

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password || !email) throw new Error('Missing pharmacy browser seed credentials.');
  await page.goto('/login?callbackUrl=%2Fpharmacy%2Fmarketing');
  const passwordInput = page.getByLabel('Password', { exact: true });
  // Password visibility confirms the credentials form has hydrated before submission.
  await expect(async () => {
    if ((await passwordInput.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(passwordInput).toHaveAttribute('type', 'text');
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await passwordInput.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/pharmacy\/marketing$/, { timeout: 60_000 });
}

function ownerEmail() {
  return process.env.PHARMACY_E2E_ADMIN_EMAIL ?? '';
}

async function openOwnerScreen(page: Page) {
  const response = await page.goto(route);
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/pharmacy\/marketing$/);
  await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible();
  await expect(
    page.getByRole('main').getByRole('combobox', { name: 'Branch', exact: true })
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function keyboardAppearance(action: Locator) {
  return action.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
      shadow: style.boxShadow,
      border: style.borderColor,
    };
  });
}

const internalText = [
  /\b(?:admin|appointments|finance|hr|pharmacy|reports|sop):[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)*\b/,
  /\b(?:org|branch|user|campaign|template|voucher|customer|staff|role|package|module)_[a-z\d_-]+\b/i,
  /\b(?:c[a-z\d]{24}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\b/i,
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:DRAFT|APPROVED|CAPTURED|DELIVERED|REJECTED|TIMEOUT|FAULT|READY|BLOCKED|SUPPRESSED|CANCELLED|EXPIRED|ACTIVE|[A-Z]{2,}(?:_[A-Z0-9]+)+)\b/,
  /\b(?:\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|\+00:00)|\d{1,2}:\d\d(?::\d\d)?\s*(?:(?:AM|PM)\s*)?(?:UTC|GMT|Z)\b|(?:UTC|GMT)\s+\d{1,2}:\d\d)/i,
];

async function selectTheme(page: Page, theme: (typeof themes)[number]) {
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
}

for (const theme of themes) {
  for (const width of widths) {
    test(`owner marketing at ${width}px in ${theme}`, async ({ page: login }, testInfo) => {
      await signIn(login, ownerEmail());
      const page = await login.context().newPage();
      await login.close();
      await page.setViewportSize({ width, height });
      await selectTheme(page, theme);
      await page.emulateMedia({
        reducedMotion: testInfo.project.name === 'mobile-chromium' ? 'reduce' : 'no-preference',
      });

      const errors: string[] = [];
      const failedRequests: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('requestfailed', (request) =>
        failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`)
      );
      page.on('response', (response) => {
        if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
      });

      await openOwnerScreen(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const main = page.getByRole('main');
      const action = main.getByRole('button', { name: 'Open branch', exact: true });
      await expect(action).toBeEnabled();

      // The shell normally owns vertical scrolling. Expand it only for capture so the
      // full-page artifact includes the content below the viewport without changing breakpoints.
      // Omit the development-only indicator from the product capture.
      if (testInfo.project.name === 'chromium-desktop') {
        await page.screenshot({
          path: `qa/pack4/s11/marketing-${width}-${theme}.png`,
          fullPage: true,
          animations: 'disabled',
          style: `
            .studio-viewport, .studio-shell, .studio-canvas {
              height: auto !important;
              overflow: visible !important;
            }
            nextjs-portal { display: none !important; }
          `,
        });
      }

      await expect.soft(page.locator('h1')).toHaveCount(1);
      expect
        .soft(
          await main.evaluate((canvas) =>
            [document.documentElement, document.body, canvas]
              .map((node) => ({
                node: node.tagName,
                horizontalOverflow: node.scrollWidth - node.clientWidth,
              }))
              .filter(({ horizontalOverflow }) => horizontalOverflow > 0)
          ),
          'Horizontal overflow in the document or Studio canvas'
        )
        .toEqual([]);

      const report = await new AxeBuilder({ page })
        .withRules([
          'aria-command-name',
          'aria-input-field-name',
          'aria-toggle-field-name',
          'button-name',
          'input-button-name',
          'label',
          'link-name',
          'select-name',
        ])
        .analyze();
      expect
        .soft(
          report.violations.map(({ id, nodes }) => ({
            id,
            targets: nodes.map(({ target }) => target),
          }))
        )
        .toEqual([]);

      const unfocused = await keyboardAppearance(action);
      const visited: string[] = [];
      for (let step = 0; step < 80; step++) {
        await page.keyboard.press('Tab');
        if (await action.evaluate((element) => element === document.activeElement)) break;
        visited.push(
          await page.evaluate(() => {
            const element = document.activeElement;
            return (
              element?.getAttribute('aria-label') ?? element?.textContent?.trim().slice(0, 40) ?? ''
            );
          })
        );
      }
      await expect.soft(action, `Tab order: ${visited.join(' → ')}`).toBeFocused();
      await expect.soft(action).toBeInViewport();
      expect.soft(await action.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
      await expect.soft.poll(() => keyboardAppearance(action)).not.toEqual(unfocused);

      const text = await page.locator('body').innerText();
      for (const pattern of internalText)
        expect.soft(text.match(pattern), String(pattern)).toBeNull();
      expect.soft(errors, 'Browser console errors').toEqual([]);
      expect.soft(failedRequests, 'Failed requests or HTTP error responses').toEqual([]);
    });
  }
}

test('the one owner h1 matches the menu at every viewport and theme', async ({ page: login }) => {
  await signIn(login, ownerEmail());
  const context = login.context();
  await login.close();
  for (const theme of themes) {
    const page = await context.newPage();
    await selectTheme(page, theme);
    for (const width of widths) {
      await test.step(`${width}px ${theme}`, async () => {
        await page.setViewportSize({ width, height });
        await openOwnerScreen(page);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect.soft(page.locator('h1'), 'Exact menu name').toHaveText(menuName, {
          timeout: 1_000,
        });
      });
    }
    await page.close();
  }
  // Marketing's h1 omits “& growth” from the menu name.
  test.fail();
});

test('cashier marketing opens or shows the standard access refusal without an error', async ({
  page,
}) => {
  await signIn(page, PHARMACY_E2E.cashierEmail);
  const response = await page.goto(route);
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/pharmacy\/marketing$/);
  const main = page.getByRole('main');
  const opened = main.getByRole('heading', { name: 'Workspace', exact: true });
  const refused = main.getByRole('heading', { name: 'Marketing access required', exact: true });
  await expect(opened.or(refused)).toBeVisible();
  if (await refused.isVisible()) {
    await expect(main.getByRole('alert')).toContainText('An owner account is required.');
  }
  await expect(
    main.getByRole('heading', { name: /marketing unavailable|something went wrong/i })
  ).toHaveCount(0);
});
