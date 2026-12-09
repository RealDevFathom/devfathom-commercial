import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { moduleDefinitionForKey } from '../../../src/lib/module-catalog';
import { chooseSelectField, selectFieldNative } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires a fresh, disposable pharmacy seed.');
test.describe.configure({ mode: 'default', timeout: 120_000 });

const widths = [375, 768, 1024, 1440];
const themes = ['light', 'dark'] as const;
const ownerId = 'user_pharmacy_settings_s20';
const ownerRoleId = 'role_pharmacy_settings_s20';
const ownerEmail = 'owner.s20@pharmacy-e2e.invalid';
const financeModuleId = 'module_pharmacy_finance_s20';
const financePackageModuleId = 'package_pharmacy_finance_s20';

type Screen = {
  path: string;
  menu: string;
  ready: string | RegExp;
  action?: { role: 'button'; name: string | RegExp };
  noAccess?: string;
};

// Nested destinations use their parent screen's link label, not the top-level Settings label.
const screens: Screen[] = [
  {
    path: 'pharmacist-check',
    menu: 'Pharmacist check at each sale',
    ready: 'Pharmacist check at each sale',
    action: { role: 'button', name: /Turn the pharmacist check (?:off|back on)/ },
  },
  {
    path: 'pin',
    menu: 'Your PIN',
    ready: 'Create your PIN',
    action: { role: 'button', name: 'Save PIN' },
    noAccess: 'Your PIN is not available here',
  },
  {
    path: 'printers',
    menu: 'Printer settings',
    ready: 'Test print',
    action: { role: 'button', name: 'Save printer settings' },
  },
  {
    path: 'provider-refunds',
    menu: 'View the provider refund account',
    ready: 'Current liability',
    noAccess: 'Finance access is required to view this account.',
  },
  {
    path: 'receipts',
    menu: 'Receipt design',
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

const originIsLocal = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);

function fixtureUrl(baseURL: string | undefined) {
  const app = baseURL ? new URL(baseURL) : null;
  if (!app || !originIsLocal(app) || app.protocol !== 'http:' || process.env.STAGING_DEMO_SEED) {
    throw new Error('S20 requires an isolated local browser and seed.');
  }
  const database = new URL(resolvePharmacyE2eDatabaseUrl());
  if (!originIsLocal(database)) throw new Error('S20 requires a local disposable database.');
  return database.href;
}

async function settingsFixture(url: string, create: boolean) {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'true', true)",
      [PHARMACY_E2E.organizationId]
    );
    if (create) {
      // The stock counter seed has an administrator, not the distinct system Owner role.
      // Add an owner with the seeded password hash. Neither stock test actor is modified.
      await db.query(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt")
         VALUES ($1,$2,'owner','Owner',true,now()) ON CONFLICT ("organizationId",key) DO NOTHING`,
        [ownerRoleId, PHARMACY_E2E.organizationId]
      );
      // Receipt reads require the same explicit counter grant as the stock seeded administrator.
      // Add it only for the synthetic owner role created above.
      await db.query(
        `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect)
         SELECT 'permission_pharmacy_settings_s20',$1,$2,capability,effect
         FROM organization_role_permissions WHERE "organizationRoleId"=$3 AND capability='pharmacy:counter'
         AND EXISTS (SELECT 1 FROM organization_roles WHERE id=$2)
         ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
        [PHARMACY_E2E.organizationId, ownerRoleId, PHARMACY_E2E.roleId]
      );
      const seed = await db.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,role,department,title,"updatedAt")
         SELECT $1,r."organizationId",r.id,'S20 Fixture Owner',$2,u.password,'ADMIN',u.department,'Owner',now()
         FROM organization_roles r JOIN users u ON u."organizationId"=r."organizationId"
         WHERE u.id=$3 AND r.key='owner' AND r."isSystem"
         ON CONFLICT (id) DO UPDATE SET password=EXCLUDED.password`,
        [ownerId, ownerEmail, PHARMACY_E2E.adminId]
      );
      expect(seed.rowCount, 'Run the disposable pharmacy seed first').toBe(1);
      if (screens.some(({ path }) => path === 'provider-refunds')) {
        // Use the real catalog module with the synthetic package, not extra cashier grants.
        const definition = moduleDefinitionForKey('pharmacy-finance');
        if (!definition) throw new Error('Pharmacy finance is missing from the catalog.');
        await db.query(
          `INSERT INTO platform_modules (id,key,name,category,band,vertical,"routePrefix","updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT (key) DO NOTHING`,
          [
            financeModuleId,
            definition.key,
            definition.name,
            definition.category,
            definition.band,
            definition.vertical,
            definition.routePrefix,
          ]
        );
        await db.query(
          `INSERT INTO platform_package_modules (id,"packageId","moduleId")
           SELECT $1,$2,id FROM platform_modules WHERE key='pharmacy-finance'
           ON CONFLICT ("packageId","moduleId") DO NOTHING`,
          [financePackageModuleId, PHARMACY_E2E.packageId]
        );
      }
    } else {
      await db.query('DELETE FROM platform_package_modules WHERE id=$1', [financePackageModuleId]);
      await db.query('DELETE FROM platform_modules WHERE id=$1', [financeModuleId]);
      await db.query('DELETE FROM users WHERE id=$1', [ownerId]);
      await db.query('DELETE FROM organization_roles WHERE id=$1', [ownerRoleId]);
    }
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required.');
  await page.goto('/login?callbackUrl=%2Fdashboard');
  const field = page.getByLabel('Password', { exact: true });
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(field).toHaveAttribute('type', 'text', { timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  // Wait for the real Auth.js session without depending on the dashboard's compilation.
  const sessionStarted = async () =>
    (await page.context().cookies()).some(({ name }) =>
      /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/.test(name)
    );
  await expect
    .poll(async () => (await chooser.isVisible()) || (await sessionStarted()), { timeout: 60_000 })
    .toBe(true);
  if (await chooser.isVisible()) await chooser.click();
  await expect.poll(sessionStarted, { timeout: 60_000 }).toBe(true);
}

function watchErrors(page: Page) {
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on('pageerror', (error) => consoleErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    const url = new URL(request.url());
    const error = request.failure()?.errorText;
    // Chromium reports canceled background route work as a failure event. A cancellation
    // for a different route is not a failed navigation or data request for this screen.
    if (
      error === 'net::ERR_ABORTED' &&
      url.origin === new URL(page.url()).origin &&
      url.pathname !== new URL(page.url()).pathname &&
      url.searchParams.has('_rsc') &&
      request.headers().rsc === '1'
    )
      return;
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

type OwnerCheck = 'heading' | 'overflow' | 'names' | 'keyboard' | 'text' | 'console' | 'requests';
type KnownDefects = Partial<Record<OwnerCheck, string>>;
const blockedPreviewScript =
  "Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed and the 'allow-scripts' permission is not set.";

function knownDefects(screen: Screen): KnownDefects {
  // The Settings link says “View the provider refund account” but the page H1 omits “View the”.
  if (screen.path === 'provider-refunds')
    return { heading: 'Provider refund account heading differs from its link' };
  // Loading the sandboxed sample receipt emits a blocked-script console error.
  if (screen.path === 'receipts')
    return { console: 'Sandboxed sample receipt emits a blocked-script console error' };
  return {};
}

let ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>>;
let cashierCookies: typeof ownerCookies;
let seedUrl: string | undefined;

test.beforeAll(async ({ browser, baseURL }, info) => {
  test.setTimeout(120_000);
  test.skip(info.project.name === 'mobile-chromium', 'The S20 suite runs its own viewport matrix.');
  seedUrl = fixtureUrl(baseURL);
  await settingsFixture(seedUrl, true);
  const context = await browser.newContext({ baseURL });
  try {
    await signIn(await context.newPage(), ownerEmail);
    ownerCookies = await context.cookies();
  } finally {
    await context.close();
  }
});

test.afterAll(async () => {
  if (seedUrl) await settingsFixture(seedUrl, false);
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
          // The ready label waits for the screen data. Background shell work can outlive it.
          await page.waitForLoadState('load');
          await page.evaluate(() => document.fonts.ready.then(() => undefined));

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

          const observed = new Map<OwnerCheck, unknown>();
          async function check(key: OwnerCheck, assertion: () => Promise<void> | void) {
            try {
              await assertion();
            } catch (error) {
              observed.set(key, error);
            }
          }

          expect(response?.ok(), 'Successful owner document response').toBe(true);
          expect(new URL(page.url()).pathname).toBe(`/pharmacy/settings/${screen.path}`);
          expect(await main.innerText()).not.toMatch(errorCopy);
          await expect(page.locator('h1')).toHaveCount(1);
          await check('heading', () =>
            expect(page.locator('h1')).toHaveText(screen.menu, { timeout: 1_000 })
          );
          await check('overflow', async () => {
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
          await check('names', async () => {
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
          await check('keyboard', async () => {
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
          await check('text', async () => {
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
          await check('console', () =>
            expect(consoleErrors, 'Console and runtime errors').toEqual([])
          );
          await check('requests', () =>
            expect(failedRequests, 'Network failures and HTTP error responses').toEqual([])
          );

          const expected = knownDefects(screen);
          if (expected.console)
            expect(consoleErrors.filter((error) => error !== blockedPreviewScript)).toEqual([]);
          const newFailures = [...observed].filter(([key]) => !expected[key]);
          if (newFailures.length)
            throw new AggregateError(
              newFailures.map(([, issue]) => issue),
              newFailures.map(([key]) => key).join(', ')
            );
          // Keep unrelated regressions and fixes visible before marking the exact known failure.
          expect([...observed.keys()].sort()).toEqual(Object.keys(expected).sort());
          if (observed.size) {
            test.fail(true, Object.values(expected).join(' / '));
            throw new AggregateError([...observed.values()], 'Known settings screen defects');
          }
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
      const heading = main.getByRole('heading', { name: screen.menu, level: 1, exact: true });
      const refused = main.getByText(
        screen.noAccess ??
          /permission required|this page is not available to you|not included in your plan/i,
        { exact: true }
      );
      await expect(heading.or(refused).first()).toBeVisible();
      const ready = main.getByText(screen.ready, { exact: true });
      await expect(ready.or(refused).first()).toBeVisible();
      await page.waitForLoadState('load');
      const denied = await refused.first().isVisible();
      expect([200, ...(denied ? [403] : [])]).toContain(response?.status());
      expect(await main.innerText()).not.toMatch(errorCopy);
      const consoleErrors = errors.consoleErrors.filter(
        (error) => !(denied && /403 \(Forbidden\)/.test(error))
      );
      expect(errors.failedRequests.filter((error) => !(denied && /^403 /.test(error)))).toEqual([]);
      if (screen.path === 'receipts') {
        expect(consoleErrors.filter((error) => error !== blockedPreviewScript)).toEqual([]);
        // The same sandboxed sample receipt emits the console error in read-only cashier view.
        test.fail(true, 'Sandboxed sample receipt emits a blocked-script console error');
      }
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
}
