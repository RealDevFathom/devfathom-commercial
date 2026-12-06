import { join } from 'node:path';

import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy counter seed.');
test.skip(({ isMobile }) => Boolean(isMobile), 'This spec owns its viewport and theme matrix.');

// Run with the default config's chromium-desktop project against the locally seeded app.
test.describe.configure({ mode: 'default', timeout: 75_000 });

const ownerUserId = 'user_prescriptions_s15_owner';
const ownerRoleId = 'role_prescriptions_s15_owner';
const ownerEmail = 'owner.s15@pharmacy-counter-e2e.devfathom.invalid';
const route = '/pharmacy/prescriptions';
const menuName = 'Prescriptions';
const widths = [375, 768, 1024, 1440];
const themes = ['light', 'dark'] as const;
const captureForm = (page: Page) => page.getByRole('form', { name: 'Capture prescription' });

function localOrigin(baseURL: string | undefined) {
  const origin = new URL(baseURL ?? '');
  expect(origin.protocol, 'use the local disposable app').toBe('http:');
  expect(origin.hostname, 'use the local disposable app').toMatch(
    /^(?:127\.0\.0\.1|(?:[\w-]+\.)*localhost)$/
  );
  return origin;
}

async function withOwnerFixture<T>(
  baseURL: string | undefined,
  run: (db: Client) => Promise<T>
): Promise<T> {
  localOrigin(baseURL);
  const url = new URL(resolvePharmacyE2eDatabaseUrl());
  expect(url.hostname, 'use the local disposable pharmacy database').toMatch(
    /^(?:127\.0\.0\.1|localhost|\[::1\])$/
  );
  const db = new Client({ connectionString: url.href });
  await db.connect();
  try {
    const role = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [
      PHARMACY_E2E.organizationId,
    ]);
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } finally {
    await db.end();
  }
}

async function seedOwner(baseURL: string | undefined) {
  const { organizationId, adminId } = PHARMACY_E2E;
  return withOwnerFixture(baseURL, async (db) => {
    // Keep any existing owner role and record ownership only when we insert one.
    const role = await db.query(
      `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
       VALUES ($1, $2, 'owner', 'Owner', true, now())
       ON CONFLICT ("organizationId", key) DO NOTHING
       RETURNING id`,
      [ownerRoleId, organizationId]
    );
    const owner = await db.query(
      `INSERT INTO users
         (id, "organizationId", "organizationRoleId", name, email, password, role, department,
          title, "updatedAt")
       SELECT $1, u."organizationId", r.id, 'Synthetic S15 Owner',
              $2, u.password, 'ADMIN', u.department, 'Owner', now()
       FROM users u JOIN organization_roles r USING ("organizationId")
       WHERE u."organizationId" = $3 AND u.id = $4 AND r.key = 'owner' AND r."isSystem"
       RETURNING id`,
      [ownerUserId, ownerEmail, organizationId, adminId]
    );
    expect(owner.rowCount).toBe(1);
    return role.rowCount === 1;
  });
}

async function removeOwner(baseURL: string | undefined, createdRole: boolean) {
  await withOwnerFixture(baseURL, async (db) => {
    const owner = await db.query(
      'DELETE FROM users WHERE "organizationId" = $1 AND id = $2 AND email = $3',
      [PHARMACY_E2E.organizationId, ownerUserId, ownerEmail]
    );
    expect(owner.rowCount).toBe(1);
    if (createdRole) {
      const role = await db.query(
        `DELETE FROM organization_roles
         WHERE "organizationId" = $1 AND id = $2 AND key = 'owner'`,
        [PHARMACY_E2E.organizationId, ownerRoleId]
      );
      expect(role.rowCount).toBe(1);
    }
  });
}

async function signIn(page: Page, baseURL: string | undefined, email: string | undefined) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set the pharmacy seed login environment variables.');
  await page.goto(new URL('/login', localOrigin(baseURL)).href);
  const passwordField = page.getByLabel('Password', { exact: true });
  // The toggle proves the credentials form is hydrated before submission.
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password', exact: true }).click();
    }
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  await expect
    .poll(
      async () =>
        /\/(?:dashboard|pharmacy)(?:\/|$)/.test(new URL(page.url()).pathname) ||
        (await chooser.isVisible()),
      {
        timeout: 30_000,
      }
    )
    .toBe(true);
  if (await chooser.isVisible()) await chooser.click();
  await expect(page).toHaveURL(/\/(?:dashboard|pharmacy)(?:[/?#]|$)/);
}

function observeLoad(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  const serverErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('requestfailed', (request) => {
    failedRequests.push(
      `${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`
    );
  });
  page.on('response', (response) => {
    if (response.status() < 400) return;
    const issue = `${response.status()} ${new URL(response.url()).pathname}`;
    failedRequests.push(issue);
    if (response.status() >= 500) serverErrors.push(issue);
  });
  return { consoleErrors, pageErrors, failedRequests, serverErrors };
}

async function assertNamedControls(page: Page) {
  // Native fields without an implicit ARIA role (date, file, password) still need a name.
  const controls = page.locator(
    ':is(button, a[href], input:not([type="hidden"]), select, textarea, [contenteditable="true"], [role="button"], [role="link"], [role="combobox"], [role="textbox"], [role="searchbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="slider"], [role="spinbutton"], [role="listbox"]):visible:not([aria-hidden="true"], [aria-hidden="true"] *, [inert], [inert] *)'
  );
  expect(await controls.count()).toBeGreaterThan(0);
  for (const control of await controls.all()) {
    await expect.soft(control).toHaveAccessibleName(/\S/, { timeout: 1_000 });
  }
}

async function captureFullPage(page: Page, width: number, theme: string) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // The Studio shell normally scrolls its canvas. Uncap only the vertical shell
  // for the screenshot so the register and refill section are not cut off.
  await page.screenshot({
    path: join('qa', 'pack4', 's15', `prescriptions-${width}-${theme}.png`),
    fullPage: true,
    animations: 'disabled',
    scale: 'css',
    style: `
      .studio-viewport, .studio-shell { height: auto !important; min-height: 100vh; }
      [data-slot="app-canvas"] { overflow-y: visible !important; }
      nextjs-portal { display: none !important; }
    `,
  });
}

const internalText = {
  permission: /\b[a-z][a-z0-9-]*:[a-z][a-z0-9_*-]*(?::[a-z0-9_*-]+)*\b/i,
  id: /\b(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|c[a-z0-9]{24}|[a-z]+_pharmacy_[a-z0-9_]+)\b/i,
  invalidValue: /\b(?:undefined|null|NaN)\b/,
  utc: /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|\+00:00)|\d{1,2}:\d{2}(?::\d{2})?\s*(?:UTC|GMT|\+00:00))\b/,
};

const rawEnum =
  /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|HELD AT PHARMACY|NOT HELD|RETURNED TO PATIENT|TRANSFERRED)\b/;

async function openOwnerScreen(page: Page, width: number, theme: (typeof themes)[number]) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
  const response = await page.goto(route);
  expect(response?.ok()).toBe(true);
  await expect(captureForm(page)).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function assertMenuTitle(page: Page) {
  const openMenu = page.getByRole('button', { name: 'Open menu', exact: true });
  const mobile = await openMenu.isVisible();
  const nav = mobile
    ? page.getByRole('dialog', { name: 'Mobile navigation' })
    : page.getByRole('navigation', { name: 'Primary navigation' });
  const item = nav.locator(`a[href="${route}"][aria-current="page"]`);
  let opened = mobile;
  if (mobile) {
    await openMenu.click();
  } else {
    // A role with a single Dispense destination gets a direct navigation link.
    const dispense = nav.getByRole('button', { name: 'Dispense', exact: true });
    await expect(item.or(dispense).first()).toBeVisible();
    if (await dispense.isVisible()) {
      await dispense.click();
      opened = true;
    }
  }

  await expect(item).toHaveAccessibleName(menuName);
  await expect(page.locator('h1')).toHaveText((await item.innerText()).trim());
  if (opened) {
    await page.keyboard.press('Escape');
    await expect(item).not.toBeVisible();
  }
}

function focusAppearance(control: Locator) {
  return control.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      outline:
        style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 ? style.outline : '',
      shadow: style.boxShadow,
      border: style.borderColor,
      background: style.backgroundColor,
    };
  });
}

async function reachCaptureByTab(page: Page) {
  const form = captureForm(page);
  // Only prepare local form state. Do not submit or upload anything.
  await form.getByRole('combobox', { name: 'Patient', exact: true }).click();
  await page.getByRole('option', { name: new RegExp(PHARMACY_E2E.patientName) }).click();
  await form.locator('input[type="file"]').setInputFiles({
    name: 'prescriptions.s15.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/dsAAAAASUVORK5CYII=',
      'base64'
    ),
  });
  const action = form.getByRole('button', { name: 'Capture prescription', exact: true });
  await expect(action).toBeEnabled();
  const resting = await focusAppearance(action);

  // Start from the main landmark, then tab naturally through the form.
  await page.getByRole('main').focus();
  const tabbable = await page
    .locator('a[href], button, input, select, textarea, [tabindex]')
    .count();
  // Native dates can take several Tab presses within one DOM element.
  const dateSegments = 3 * (await form.locator('input[type="date"]').count());
  for (let attempt = 0; attempt < tabbable + dateSegments; attempt++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((element) => element === document.activeElement)) break;
  }
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport({ ratio: 1 });
  expect(await action.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  await expect.poll(() => focusAppearance(action)).not.toEqual(resting);
  await page.keyboard.press('Tab');
  await expect(action).not.toBeFocused();
}

test.describe('seeded owner', () => {
  let ownerState: Awaited<ReturnType<BrowserContext['storageState']>>;

  let createdOwnerRole: boolean | undefined;

  test.beforeAll(async ({ browser, baseURL }) => {
    createdOwnerRole = await seedOwner(baseURL);
    const context = await browser.newContext();
    try {
      await signIn(await context.newPage(), baseURL, ownerEmail);
      ownerState = await context.storageState();
    } finally {
      await context.close();
    }
  });
  test.afterAll(async ({ baseURL }) => {
    if (createdOwnerRole !== undefined) await removeOwner(baseURL, createdOwnerRole);
  });

  test.use({ storageState: async ({}, provide) => provide(ownerState) });

  for (const width of widths) {
    for (const theme of themes) {
      test(`Prescriptions owner screen at ${width}px in ${theme}`, async ({ page }) => {
        const load = observeLoad(page);
        await openOwnerScreen(page, width, theme);
        await captureFullPage(page, width, theme);

        const headings = page.locator('h1');
        await expect.soft(headings).toHaveCount(1);
        await assertMenuTitle(page);
        const horizontalOverflow = await page.evaluate(() =>
          [document.documentElement, document.body, document.querySelector('main')!].map(
            (element) => element.scrollWidth - element.clientWidth
          )
        );
        expect.soft(horizontalOverflow).toEqual([0, 0, 0]);
        await assertNamedControls(page);

        const text = await page.locator('body').innerText();
        for (const [kind, pattern] of Object.entries(internalText)) {
          expect.soft(text, `visible text must not contain a raw ${kind}`).not.toMatch(pattern);
        }
        await reachCaptureByTab(page);

        expect.soft(load.consoleErrors).toEqual([]);
        expect.soft(load.pageErrors).toEqual([]);
        expect.soft(load.failedRequests).toEqual([]);
      });
    }
  }
  test('the register does not expose raw enum labels across the owner matrix', async ({
    context,
  }) => {
    const captures = [];
    for (const width of widths) {
      for (const theme of themes) {
        const page = await context.newPage();
        try {
          await openOwnerScreen(page, width, theme);
          captures.push({ width, theme, text: await page.locator('body').innerText() });
        } finally {
          await page.close();
        }
      }
    }
    // The register only replaces underscores in the custody enum, exposing HELD AT PHARMACY.
    test.fail();
    for (const { width, theme, text } of captures) {
      expect.soft(text, `${width}px in ${theme} must not contain a raw enum`).not.toMatch(rawEnum);
    }
  });
});

test('seeded cashier sees the screen or the standard access refusal, never a load error', async ({
  page,
  baseURL,
}) => {
  await signIn(page, baseURL, PHARMACY_E2E.cashierEmail);
  const load = observeLoad(page);
  const response = await page.goto(route);
  expect([200, 403]).toContain(response?.status());

  const refusal = page.getByRole('status').filter({
    has: page.getByRole('heading', { name: 'You do not have prescription access', exact: true }),
  });
  await expect(captureForm(page).or(refusal)).toBeVisible();
  if (await refusal.isVisible()) {
    await expect(refusal).toContainText('Ask a workspace administrator to add it to your role.');
  }
  await expect(
    page.getByRole('heading', { name: 'Prescriptions could not be loaded' })
  ).toHaveCount(0);
  expect(load.pageErrors).toEqual([]);
  expect(load.serverErrors).toEqual([]);
});
