import { resolve } from 'node:path';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { removeSyntheticOwner, seedSyntheticOwner, type SyntheticOwner } from './synthetic-owner';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');

const screen = 'controlled-register';
const route = `/pharmacy/${screen}`;
const menuName = 'Controlled register';
const ownerEmail = 'controlled-register.s5.owner@pharmacy-counter-e2e.devfathom.invalid';
const ownerId = 'user_controlled_register_s5_owner';
const entryId = 'register_entry_s5_purchase';
const overrideId = 'permission_controlled_register_s5_owner';
const assignmentId = 'assignment_controlled_register_s5_owner';
const syntheticOwner: SyntheticOwner = {
  organizationId: PHARMACY_E2E.organizationId,
  userId: ownerId,
  email: ownerEmail,
  name: 'Synthetic S5 Owner',
  roleId: 'role_controlled_register_s5_owner',
  sourceUserId: PHARMACY_E2E.adminId,
};
const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;

test.describe.configure({ mode: 'default', timeout: 90_000 });

let ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>>;

const internalEnum =
  /\b(?:PURCHASE|SALE|CORRECTION|RETURN_TO_SUPPLIER|OPEN|APPROVED)\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;
const internalText = [
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:pharmacy|sop|inventory|finance|org|members|reports):[a-z][a-z0-9:_-]*\b/,
  /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\bc[a-z0-9]{24}\b|\b[a-z]+_(?:[a-z0-9]+_){2,}[a-z0-9]+\b/i,
  internalEnum,
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[^\s]*|\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:[AP]M\s*)?(?:Z|UTC|GMT|\+00:?00)\b/,
];

test.beforeAll(async ({ browser, baseURL }) => {
  const target = new URL(resolvePharmacyE2eDatabaseUrl());
  const loopback = ['127.0.0.1', 'localhost', '[::1]'];
  if (
    !baseURL ||
    !loopback.includes(new URL(baseURL).hostname) ||
    !loopback.includes(target.hostname)
  ) {
    throw new Error('S5 requires a loopback app and database.');
  }
  const db = new Client({ connectionString: target.href });
  const { organizationId, branchId } = PHARMACY_E2E;
  await db.connect();
  try {
    const role = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
    // Use a real system Owner. This spec owns its synthetic Owner user, safety override and
    // branch assignment and removes them in afterAll. The ledger-backed purchase the screen
    // lists is append-only, so it is seeded by scripts/seed-pharmacy-e2e.ts instead.
    await seedSyntheticOwner(db, syntheticOwner);
    await db.query(
      `INSERT INTO user_permission_overrides
         (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
       VALUES ($3, $1, $2, 'pharmacy:safety', 'ALLOW',
         'Synthetic S5 register owner fixture', now())
       ON CONFLICT ("userId", capability) DO NOTHING`,
      [organizationId, ownerId, overrideId]
    );
    await db.query(
      `INSERT INTO pharmacy_branch_assignments
         (id, "organizationId", "branchId", "userId", "updatedAt")
       VALUES ($4, $1, $2, $3, now())
       ON CONFLICT ("organizationId", "branchId", "userId") DO NOTHING`,
      [organizationId, branchId, ownerId, assignmentId]
    );
    const entry = await db.query(
      'SELECT id FROM pharmacy_controlled_register_entries WHERE id = $1 AND "organizationId" = $2',
      [entryId, organizationId]
    );
    expect(entry.rowCount, 'ledger-backed S5 register entry (run the pharmacy E2E seed)').toBe(1);
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
  ownerCookies = await signedInCookies(browser, baseURL, ownerEmail);
});

test.afterAll(async () => {
  const target = new URL(resolvePharmacyE2eDatabaseUrl());
  const db = new Client({ connectionString: target.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [
      PHARMACY_E2E.organizationId,
    ]);
    await db.query(
      'DELETE FROM pharmacy_branch_assignments WHERE id = $1 AND "organizationId" = $2',
      [assignmentId, PHARMACY_E2E.organizationId]
    );
    await db.query(
      'DELETE FROM user_permission_overrides WHERE id = $1 AND "organizationId" = $2',
      [overrideId, PHARMACY_E2E.organizationId]
    );
    await removeSyntheticOwner(db, syntheticOwner);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await db.end();
  }
});

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  // A working password toggle confirms the credentials form has hydrated.
  await expect(async () => {
    const show = page.getByRole('button', { name: 'Show password' });
    if (await show.isVisible()) await show.click();
    await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'text', {
      timeout: 1000,
    });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const chooser = page.getByText('Choose a workspace', { exact: true });
  await expect
    .poll(async () => /\/(dashboard|pharmacy)(?:[/?]|$)/.test(page.url()) || chooser.isVisible(), {
      timeout: 45_000,
    })
    .toBe(true);
  if (await chooser.isVisible()) {
    await page.getByRole('button', { name: /Fathom Pharmacy E2E/i }).click();
  }
  await expect(page).toHaveURL(/\/(dashboard|pharmacy)(?:[/?]|$)/);
}

async function signedInCookies(browser: Browser, baseURL: string | undefined, email: string) {
  const session = await browser.newContext({ baseURL });
  try {
    await signIn(await session.newPage(), email);
    return await session.cookies();
  } finally {
    await session.close();
  }
}

function observeLoad(page: Page) {
  const consoleErrors: { text: string; url: string }[] = [];
  const runtimeErrors: string[] = [];
  const httpErrors: string[] = [];
  const responseStatus = new WeakMap<Request, number>();
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push({ text: message.text(), url: message.location().url });
    }
  });
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('requestfailed', (request) => {
    const url = new URL(request.url());
    const failure = request.failure()?.errorText;
    // Next may cancel consumption of an already successful speculative RSC response.
    if (
      failure === 'net::ERR_ABORTED' &&
      request.resourceType() === 'fetch' &&
      request.headers()['next-router-prefetch'] === '1' &&
      url.searchParams.has('_rsc') &&
      responseStatus.get(request) === 200
    )
      return;
    runtimeErrors.push(`${request.method()} ${url.pathname}: ${failure}`);
  });
  page.on('response', (response) => {
    responseStatus.set(response.request(), response.status());
    if (response.status() >= 400) {
      httpErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  return { consoleErrors, runtimeErrors, httpErrors };
}

async function openOwnerRegister(page: Page, theme: (typeof themes)[number]) {
  await page.context().addCookies(ownerCookies);
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
  const load = observeLoad(page);
  const response = await page.goto(route, { timeout: 60_000 });
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(new RegExp(`${route}$`));
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Register', exact: true })).toBeVisible({
    timeout: 45_000,
  });
  await expect(main.getByText(/Synthetic S5 Supplier/).filter({ visible: true })).toBeVisible();
  return { main, load };
}

async function expectAccessibleNames(page: Page) {
  // Include password fields (which have no implicit textbox role) and custom role controls.
  const controls = page.locator(
    'button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link], ' +
      '[role=textbox], [role=combobox], [role=checkbox], [role=radio], [role=spinbutton], [role=switch], [role=slider]'
  );
  for (const control of await controls.filter({ visible: true }).all()) {
    // The shared SelectField keeps an aria-hidden native form bridge under its named trigger.
    if (
      await control.evaluate((element) => element.closest('[aria-hidden=true], [inert]') !== null)
    )
      continue;
    const label = await control.evaluate((element) => element.outerHTML.split('>')[0]);
    await expect.soft(control, label).toHaveAccessibleName(/\S/, { timeout: 750 });
  }
}

async function renderedText(page: Page) {
  return page.locator('body').evaluate((body) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const text: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!node.textContent?.trim() || !parent || getComputedStyle(parent).visibility !== 'visible')
        continue;
      // Native SelectField bridge options are not displayed. Open picker options are checked separately.
      if (parent.closest('select[data-select-field-native][aria-hidden=true]')) continue;
      range.selectNodeContents(node);
      if ([...range.getClientRects()].some(({ width, height }) => width > 0 && height > 0)) {
        text.push(node.textContent);
      }
    }
    return text.join('\n');
  });
}

async function focusDecoration(control: Locator) {
  return control.evaluate((element) => {
    const { outline, boxShadow, borderColor, backgroundColor, color, textDecorationLine } =
      getComputedStyle(element);
    return { outline, boxShadow, borderColor, backgroundColor, color, textDecorationLine };
  });
}

async function expectTabToPrint(page: Page, main: Locator) {
  const action = main.getByRole('button', { name: 'Print register', exact: true });
  await expect(action).toBeEnabled();
  const restingStyle = await focusDecoration(action);
  const visited = await page.evaluateHandle(() => new Set<Element>());
  try {
    for (let count = 0; count < 100; count++) {
      await page.keyboard.press('Tab');
      if (await action.evaluate((element) => document.activeElement === element)) break;
      const repeated = await visited.evaluate((seen) => {
        const focused = document.activeElement;
        if (!focused || seen.has(focused)) return true;
        seen.add(focused);
        return false;
      });
      expect(repeated, 'Tab order cycled before reaching Print register').toBe(false);
    }
  } finally {
    await visited.dispose();
  }
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport();
  expect(await action.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  await expect.poll(() => focusDecoration(action)).not.toEqual(restingStyle);
  await page.keyboard.press('Tab');
  await expect(action).not.toBeFocused();
}

for (const width of widths) {
  for (const theme of themes) {
    test.describe(`${width}px ${theme}`, () => {
      test.use({
        viewport: { width, height: 900 },
        isMobile: false,
        hasTouch: false,
        deviceScaleFactor: 1,
        reducedMotion: width <= 768 ? 'reduce' : 'no-preference',
      });

      test('owner can use the controlled register', async ({ page }) => {
        const { main, load } = await openOwnerRegister(page, theme);
        // The Studio canvas scrolls inside the shell. Expand only the capture height so
        // the full-page evidence includes the whole register and correction form.
        const viewport = page.viewportSize()!;
        const remainingHeight = await main.evaluate(
          (element) => element.scrollHeight - element.clientHeight
        );
        if (remainingHeight > 0) {
          await page.setViewportSize({ width, height: viewport.height + remainingHeight });
        }
        await page.screenshot({
          path: resolve('qa/pack4/s5', `${screen}-${width}-${theme}.png`),
          fullPage: true,
          animations: 'disabled',
          caret: 'hide',
        });
        if (remainingHeight > 0) await page.setViewportSize(viewport);
        await expect.soft(page.locator('h1')).toHaveCount(1);
        await expect.soft(main.locator('h1')).toHaveText(menuName);
        for (const container of [page.locator('html'), page.locator('body'), main]) {
          const size = await container.evaluate(({ scrollWidth, clientWidth }) => ({
            scrollWidth,
            clientWidth,
          }));
          expect
            .soft(size.scrollWidth, `horizontal overflow at ${width}px`)
            .toBeLessThanOrEqual(size.clientWidth);
        }
        await expectAccessibleNames(page);
        const visibleText = await renderedText(page);
        expect.soft(visibleText).toContain('15 Jun 2026, 3:30 PM PKT');
        for (const pattern of internalText) expect.soft(visibleText).not.toMatch(pattern);
        await expectTabToPrint(page, main);
        expect.soft(load.consoleErrors).toEqual([]);
        expect.soft(load.runtimeErrors).toEqual([]);
        expect.soft(load.httpErrors).toEqual([]);
      });

      test('entry choices use customer-facing text', async ({ page }) => {
        const { main } = await openOwnerRegister(page, theme);
        await main.getByRole('combobox', { name: 'Entry to correct' }).click();
        const options = page.getByRole('option').filter({ visible: true });
        await expect(
          options.filter({ hasText: PHARMACY_E2E.medicines.controlled.batchNumber })
        ).toBeVisible();
        const choices = (await options.allTextContents()).join('\n');
        for (const pattern of internalText.filter((pattern) => pattern !== internalEnum)) {
          expect(choices).not.toMatch(pattern);
        }
        await page.keyboard.press('Escape');
        await expect(options).toHaveCount(0);
        test.fail(); // The correction picker renders the raw PURCHASE enum in its option label.
        expect(choices).not.toMatch(internalEnum);
      });
    });
  }
}

test('cashier gets an open register or the standard no-access state', async ({
  page,
  browser,
  baseURL,
}) => {
  await page
    .context()
    .addCookies(await signedInCookies(browser, baseURL, PHARMACY_E2E.cashierEmail));
  const { consoleErrors, httpErrors, runtimeErrors } = observeLoad(page);
  const response = await page.goto(route, { timeout: 60_000 });
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(new RegExp(`${route}$`));
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: menuName, level: 1 })).toBeVisible();
  const register = main.getByRole('heading', { name: 'Register', exact: true });
  const denial = main.getByRole('status').filter({
    has: page.getByRole('heading', { name: 'You do not have controlled-register access' }),
  });
  await expect(register.or(denial)).toBeVisible({ timeout: 45_000 });
  const denied = await denial.isVisible();
  if (denied) await expect(register).toHaveCount(0);
  await expect(main.getByRole('alert')).toHaveCount(0);
  expect(runtimeErrors).toEqual([]);
  const permissionRefusal =
    /^\/api\/trpc\/pharmacySafety\.branches(?:,pharmacySafety\.controlledPharmacists)?$/;
  expect(
    httpErrors.filter(
      (failure) =>
        !(denied && failure.startsWith('403 ') && permissionRefusal.test(failure.slice(4)))
    )
  ).toEqual([]);
  expect(
    consoleErrors.filter(
      ({ text, url }) =>
        !(
          denied &&
          url &&
          permissionRefusal.test(new URL(url).pathname) &&
          /Failed to load resource.*403/.test(text)
        )
    )
  ).toEqual([]);
});
