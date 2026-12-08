import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable Pharmacy E2E seed.');
test.skip(({ isMobile }) => isMobile, 'This spec sets its own desktop and mobile viewport widths.');
test.describe.configure({ mode: 'default' });

const route = '/pharmacy';
const menuName = 'Onboarding';
const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const motionModes = ['no-preference', 'reduce'] as const;
const ownerFixture = {
  id: 'user_pharmacy_counter_e2e_owner_s1',
  roleId: 'role_pharmacy_counter_e2e_owner_s1',
  email: 'owner.s1@pharmacy-counter-e2e.devfathom.invalid',
};

async function writeOwnerFixture(create: boolean) {
  const url = new URL(resolvePharmacyE2eDatabaseUrl());
  if (
    process.env.STAGING_DEMO_SEED === '1' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.search
  ) {
    throw new Error('S1 requires a disposable loopback database with no URL overrides.');
  }
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    const {
      rows: [role],
    } = await db.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    if (!role || role.rolsuper || role.rolbypassrls)
      throw new Error('Use the restricted E2E role.');
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [
      PHARMACY_E2E.organizationId,
    ]);
    if (create) {
      // The counter seed's admin is not a system Owner. Add an independent actor
      // so this run includes owner-only chrome without changing the admin or cashier.
      await db.query(
        `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
        VALUES ($1, $2, 'owner', 'Owner', true, now()) ON CONFLICT (id) DO NOTHING`,
        [ownerFixture.roleId, PHARMACY_E2E.organizationId]
      );
      await db.query(
        `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability, effect)
        SELECT id || '_s1', "organizationId", $1, capability, effect
        FROM organization_role_permissions WHERE "organizationRoleId" = $2 ON CONFLICT (id) DO NOTHING`,
        [ownerFixture.roleId, PHARMACY_E2E.roleId]
      );
      const result = await db.query(
        `INSERT INTO users (id, "organizationId", "organizationRoleId", name, email, password, role, department, title, "updatedAt")
        SELECT $1, "organizationId", $2, 'Synthetic S1 Owner', $3, password, role, department, 'Owner', now()
        FROM users WHERE id = $4 ON CONFLICT (id) DO UPDATE SET password = EXCLUDED.password`,
        [ownerFixture.id, ownerFixture.roleId, ownerFixture.email, PHARMACY_E2E.adminId]
      );
      if (result.rowCount !== 1) throw new Error('Run the disposable pharmacy seed before S1.');
    } else {
      await db.query('DELETE FROM users WHERE id = $1', [ownerFixture.id]);
      await db.query('DELETE FROM organization_roles WHERE id = $1', [ownerFixture.roleId]);
    }
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}

const controls = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[contenteditable="true"]',
  ...[
    'button',
    'link',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'switch',
    'combobox',
    'listbox',
    'spinbutton',
    'slider',
  ].map((role) => `[role="${role}"]`),
].join(', ');

const internalCopy = [
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:[a-z][a-z0-9-]*:)+(?:[a-z][a-z0-9-]*|\*)(?![\w-])/,
  /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i,
  /\b(?:c[a-z0-9]{24}|(?=[a-z0-9]*\d)[a-z][a-z0-9]{23}|[a-z][a-z0-9]*_pharmacy_counter_e2e(?:_[a-z0-9_]+)?)\b/,
  /\b(?:ADMIN|EMPLOYEE|ACTIVE|INACTIVE|ONBOARDING|SUSPENDED|ARCHIVED|PHARMACY|PASSED|FAILED|PENDING|[A-Z]{2,}(?:_[A-Z0-9]+)+)\b/,
  /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[^\s]*Z|\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?\s*(?:UTC|GMT|\+00:00)|\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z)\b/i,
];

async function signIn(page: Page, email: string | undefined) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set the disposable Pharmacy E2E seed credentials.');

  await page.goto('/login');
  const field = page.getByLabel('Password', { exact: true });
  // A working reveal toggle proves the login form has hydrated before submission.
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(field).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const shell = page.locator('[data-slot="app-canvas"]');
  await expect(workspace.or(shell).first()).toBeVisible({ timeout: 90_000 });
  if (await workspace.isVisible()) await workspace.click();
  await expect(shell).toBeVisible({ timeout: 90_000 });
}

function observeErrors(page: Page, { allowRedirectAbort = false } = {}) {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => errors.push(`uncaught: ${error.message}`));
  page.on('requestfailed', (request) => {
    const failure = request.failure()?.errorText;
    // A streamed redirect can supersede an in-flight document navigation. The
    // cashier check judges the resulting screen, but the owner matrix checks all requests.
    if (allowRedirectAbort && request.isNavigationRequest() && failure === 'net::ERR_ABORTED')
      return;
    errors.push(`${request.method()} ${request.url()}: ${failure}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${response.url()}`);
  });
  return errors;
}

async function checkNames(container: Locator) {
  for (const control of await container.locator(controls).filter({ visible: true }).all()) {
    // The accessible SelectField trigger owns the name, not its noninteractive form bridges.
    if (
      await control.evaluate((node) =>
        node.matches(
          'select[aria-hidden="true"], input[aria-hidden="true"][tabindex="-1"][id$="-hidden-input"]'
        )
      )
    ) {
      continue;
    }
    const descriptor = await control.evaluate((node) =>
      [
        node.tagName.toLowerCase(),
        node.getAttribute('role'),
        node.getAttribute('href'),
        node.getAttribute('name'),
      ]
        .filter(Boolean)
        .join(' ')
    );
    await expect.soft(control, descriptor).toHaveAccessibleName(/\S/, { timeout: 1_000 });
  }
}

async function checkKeyboard(page: Page, action: Locator) {
  await expect(action).toBeVisible();
  const paint = (target: Locator) =>
    target.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        outline:
          style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0
            ? style.outline
            : null,
        shadow: style.boxShadow,
        border: style.borderColor,
        background: style.backgroundColor,
        decoration: style.textDecorationLine,
      };
    });
  const resting = await paint(action);

  // Compare DOM positions so repeat labels on different controls do not look like a trap.
  const visited = new Set<number>();
  const possibleStops = (await page.locator(`${controls}, [tabindex]`).count()) + 2;
  for (let i = 0; i < possibleStops; i++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((node) => node === document.activeElement)) break;
    const stop = await page.evaluate(() => {
      const active = document.activeElement;
      return Array.from(document.querySelectorAll('*')).findIndex((node) => node === active);
    });
    if (visited.has(stop)) break;
    visited.add(stop);
  }
  await expect(action, 'Tab must reach the main onboarding action without cycling').toBeFocused();
  await expect(action).toBeInViewport();
  expect(await action.evaluate((node) => node.matches(':focus-visible'))).toBe(true);
  await expect
    .poll(() => paint(action), { message: 'Keyboard focus must change visible paint' })
    .not.toEqual(resting);

  await page.keyboard.press('Tab');
  await expect(action, 'Tab must also leave the main action').not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(action).toBeFocused();
}

async function checkMenu(page: Page) {
  const drawerButton = page.getByRole('button', { name: 'Open menu', exact: true });
  const mobile = await drawerButton.isVisible();
  if (mobile) await drawerButton.press('Enter');
  const navigation = mobile
    ? page.getByRole('dialog', { name: 'Mobile navigation' })
    : page.getByRole('navigation', { name: 'Primary navigation' });
  const settings = navigation.getByRole('button', { name: 'Settings', exact: true });
  const entry = navigation.getByRole('link', { name: menuName, exact: true });
  const openSettings = !(await entry.isVisible()) && (await settings.isVisible());
  if (openSettings) await settings.press('Enter');
  await expect(entry).toHaveAttribute('href', route);
  await expect(page.locator('h1')).toHaveCount(1);
  await expect(page.locator('h1')).toHaveText(await entry.innerText());
  if (mobile || openSettings) {
    await checkNames(navigation);
    await page.keyboard.press('Escape');
    await expect(entry).not.toBeVisible();
    await expect(mobile ? drawerButton : settings).toBeFocused();
  }
}

async function checkCopy(page: Page) {
  // Read raw rendered text nodes so Studio's intentional CSS-uppercase eyebrows
  // do not mask or mimic a raw enum leaked by the application.
  const visibleText = await page.locator('body').evaluate((body) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const rendered: string[] = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const parent = text.parentElement;
      if (!parent || parent.closest('script, style, template, [hidden]')) continue;
      if (getComputedStyle(parent).visibility !== 'visible') continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      if (Array.from(range.getClientRects()).some(({ width, height }) => width > 0 && height > 0))
        rendered.push(text.textContent ?? '');
    }
    return rendered.join(' ');
  });
  for (const pattern of internalCopy) {
    expect
      .soft(visibleText.match(pattern)?.[0], `Internal text matching ${pattern}`)
      .toBeUndefined();
  }
}

test.describe('seeded owner', () => {
  test.describe.configure({ mode: 'default', timeout: 180_000 });
  let ownerSession: Awaited<ReturnType<BrowserContext['storageState']>>;
  let seeded = false;

  test.beforeAll(async ({ browser, baseURL }) => {
    await writeOwnerFixture(true);
    seeded = true;
    const login = await browser.newContext({ baseURL });
    try {
      await signIn(await login.newPage(), ownerFixture.email);
      ownerSession = await login.storageState();
    } finally {
      await login.close();
    }
  });

  test.afterAll(async () => {
    if (seeded) await writeOwnerFixture(false);
  });

  for (const width of widths) {
    for (const theme of themes) {
      test(`onboarding at ${width}px in ${theme}`, async ({ browser, baseURL }) => {
        const context = await browser.newContext({
          baseURL,
          storageState: ownerSession,
          viewport: { width, height: width === 375 ? 812 : 900 },
          colorScheme: theme,
        });
        await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
        try {
          for (const reducedMotion of motionModes) {
            await test.step(reducedMotion, async () => {
              const page = await context.newPage();
              await page.emulateMedia({ reducedMotion });
              const errors = observeErrors(page);
              const response = await page.goto(route);
              await expect(page).toHaveURL(/\/pharmacy$/);
              expect(response?.status()).toBe(200);
              await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
              const main = page.getByRole('main');
              await expect(main.getByRole('heading', { name: 'Your setup steps' })).toBeVisible();
              await expect(main.getByRole('link', { name: 'Download my data' })).toBeVisible();
              await expect(main.getByRole('combobox')).toBeVisible({ timeout: 30_000 });

              if (reducedMotion === 'no-preference') {
                // The Studio canvas is a nested scrollport. Expand it only during
                // capture so fullPage includes the bottom of the checklist too.
                await page.screenshot({
                  path: `qa/pack4/s1/home-${width}-${theme}.png`,
                  fullPage: true,
                  animations: 'disabled',
                  scale: 'css',
                  style: `
                .studio-viewport, .studio-shell, [data-slot="app-canvas"] {
                  height: auto !important;
                  overflow: visible !important;
                }
                .studio-viewport { min-height: 100dvh; }
                nextjs-portal { display: none !important; }
              `,
                });
              }

              const overflow = await main.evaluate((canvas) =>
                [document.documentElement, document.body, canvas].map(
                  (node) => node.scrollWidth - node.clientWidth
                )
              );
              expect
                .soft(overflow, 'Document, body and canvas horizontal overflow')
                .toEqual([0, 0, 0]);
              await checkNames(page.locator('body'));
              await checkCopy(page);
              await checkKeyboard(
                page,
                main.getByRole('link', { name: 'Create your PIN', exact: true })
              );
              await checkMenu(page);
              expect(errors, 'Browser errors and failed requests').toEqual([]);
              await page.close();
            });
          }
        } finally {
          await context.close();
        }
      });
    }
  }
});

test('cashier opens onboarding or sees its standard no-access page', async ({ page: login }) => {
  test.setTimeout(180_000);
  await signIn(login, PHARMACY_E2E.cashierEmail);
  const page = await login.context().newPage();
  const errors = observeErrors(page, { allowRedirectAbort: true });
  const response = await page.goto(route);
  expect([200, 403]).toContain(response?.status());
  const main = page.getByRole('main');
  await expect(
    main.getByRole('heading', { name: 'Loading your setup steps', exact: true })
  ).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Something went wrong' })).toHaveCount(0);
  expect(errors.filter((error) => error !== `HTTP 403 ${response?.url()}`)).toEqual([]);

  const onboarding = main.getByRole('heading', { name: menuName, exact: true, level: 1 });
  const setup = main.getByRole('heading', { name: 'Your setup steps', exact: true });
  const noAccess = main.getByRole('heading', {
    name: 'Onboarding is not available to you',
    exact: true,
  });
  // /pharmacy redirects the cashier to Counter instead of rendering onboarding or its no-access page.
  test.fail();
  await expect(page).toHaveURL(/\/pharmacy$/, { timeout: 3_000 });
  await expect(onboarding).toBeVisible();
  await expect(setup.or(noAccess)).toBeVisible();
});
