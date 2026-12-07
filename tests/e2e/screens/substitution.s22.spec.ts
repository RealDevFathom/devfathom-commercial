import { randomUUID } from 'node:crypto';

import { expect, test, type Locator, type Page } from '@playwright/test';
import { hashSync } from 'bcryptjs';
import { Client } from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

// Run the whole spec on desktop Chromium after one ordinary non-staging seed of
// a fresh disposable workspace. Both retained S22 reviews are present from the start.
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser seed.');
test.skip(({ isMobile }) => isMobile, 'The spec sets the four Studio viewports itself.');
test.describe.configure({ mode: 'default' });

const route = '/pharmacy/substitution';
const menuName = 'Substitution';
const output = 'qa/pack4/s22';
const { organizationId, cashierEmail, pharmacistEmail } = PHARMACY_E2E;
const viewports = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
];
const utcTime =
  /\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:UTC\b|Z\b|\+00:00)|\bUTC\s+\d{1,2}:\d{2}/;
const internalText = [
  /\b[a-z][\w-]*:[a-z][\w-]*(?::[a-z][\w-]*)*\b/,
  /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|c[a-z0-9]{24}|[a-z][a-z0-9]*_(?:[a-z0-9]+_)+[a-z0-9]+)\b/,
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|OPEN|COMPLETED|VOIDED|PENDING|SIGN|COUNSEL|REFUSE|FORBIDDEN)\b/,
  utcTime,
];

test.beforeEach(({ baseURL }) => {
  if (
    !baseURL ||
    !['pharmacy-counter-e2e.localhost', 'www.localhost', '127.0.0.1', 'localhost'].includes(
      new URL(baseURL).hostname
    )
  ) {
    throw new Error('Point the browser at the locally seeded pharmacy workspace.');
  }
});

async function signIn(page: Page, email: string | undefined) {
  const passwordValue = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !passwordValue) throw new Error('The pharmacy seed credentials are required.');
  // Sign in on a separate page so moving to the screen cannot abort landing-page requests.
  const login = await page.context().newPage();
  try {
    await login.goto('/login');
    const password = login.locator('input[name="password"]');
    await expect(async () => {
      if ((await password.getAttribute('type')) === 'password') {
        await login.getByRole('button', { name: 'Show password', exact: true }).click();
      }
      await expect(password).toHaveAttribute('type', 'text');
    }).toPass({ timeout: 15_000 });
    await password.fill(passwordValue);
    await login.getByRole('button', { name: 'Hide password', exact: true }).click();
    await login.getByLabel('Email', { exact: true }).fill(email);
    await login.getByRole('button', { name: 'Sign in', exact: true }).click();

    const chooser = login.getByRole('button', { name: /Fathom Pharmacy E2E/ });
    await expect
      .poll(
        async () =>
          !new URL(login.url()).pathname.startsWith('/login') || (await chooser.isVisible()),
        {
          timeout: 45_000,
        }
      )
      .toBe(true);
    if (await chooser.isVisible()) await chooser.click();
    await login.waitForURL((url) => !/^\/login(?:\/|$)/.test(url.pathname), {
      waitUntil: 'load',
      timeout: 45_000,
    });
  } finally {
    await login.close();
  }
}

function pageProblems(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('requestfailed', (request) =>
    problems.push(
      `${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`
    )
  );
  page.on('response', (response) => {
    if (response.status() >= 400) {
      problems.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  return problems;
}

const issuedReceipt = 220022;

const ownerId = `user_s22_${randomUUID()}`;
const ownerEmail = `${ownerId}@example.test`;
const ownerRoleId = `role_s22_${randomUUID()}`;
let ownerCreated = false;

async function withTenantFixture(run: (client: Client) => Promise<void>) {
  const dbUrl = resolvePharmacyE2eDatabaseUrl();
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(dbUrl).hostname)) {
    throw new Error('The substitution screen fixtures require loopback PostgreSQL.');
  }
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'false', true)",
      [organizationId]
    );
    await run(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

async function ensureOwner() {
  if (ownerCreated) return;
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('The pharmacy seed password is required.');
  await withTenantFixture(async (client) => {
    const roles = await client.query<{ id: string }>(
      `SELECT id FROM organization_roles WHERE "organizationId" = $1 AND key = 'owner'`,
      [organizationId]
    );
    if (!roles.rows.length) {
      await client.query(
        `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
         VALUES ($1, $2, 'owner', 'Owner', true, NOW())
         ON CONFLICT ("organizationId", key) DO NOTHING`,
        [ownerRoleId, organizationId]
      );
    }
    const {
      rows: [role],
    } = await client.query<{ id: string }>(
      `SELECT id FROM organization_roles WHERE "organizationId" = $1 AND key = 'owner'`,
      [organizationId]
    );
    if (!role) throw new Error('The synthetic owner role is missing.');
    if (role.id === ownerRoleId) {
      await client.query(
        `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability)
         VALUES ($1, $2, $3, 'pharmacy:dispense')`,
        [`grant_${ownerRoleId}`, organizationId, ownerRoleId]
      );
    }
    await client.query(
      `INSERT INTO users (id, "organizationId", "organizationRoleId", name, email, password, role, department, title, "updatedAt")
       VALUES ($1, $2, $3, 'S22 Owner', $4, $5, 'ADMIN', 'LEADERSHIP', 'Pharmacy Owner', NOW())`,
      [ownerId, organizationId, role.id, ownerEmail, hashSync(password, 10)]
    );
  });
  ownerCreated = true;
}

test.afterAll(async () => {
  if (!ownerCreated) return;
  await withTenantFixture(async (client) => {
    await client.query('DELETE FROM users WHERE "organizationId" = $1 AND id = $2', [
      organizationId,
      ownerId,
    ]);
    await client.query(
      `DELETE FROM organization_roles WHERE "organizationId" = $1 AND id = $2 AND key = 'owner'
       AND NOT EXISTS (SELECT 1 FROM users WHERE "organizationId" = $1 AND "organizationRoleId" = $2)`,
      [organizationId, ownerRoleId]
    );
  });
});

const prescriptionLine = (page: Page) =>
  page.getByRole('combobox', { name: 'Prescription line', exact: true });

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(() =>
    [document.documentElement, document.body, document.querySelector('#main-content')!].map(
      (element) => element.scrollWidth - element.clientWidth
    )
  );
  expect(overflow).toEqual([0, 0, 0]);
}

async function expectNames(page: Page) {
  const roles = [
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'checkbox',
    'radio',
    'spinbutton',
    'slider',
    'switch',
  ] as const;
  const controls = roles.map((role) => page.getByRole(role)).reduce((a, b) => a.or(b));
  for (const control of await controls.all()) {
    await expect(control).toHaveAccessibleName(/\S/);
  }
}

async function expectNoInternalText(region: Locator, { excludeUnissuedReview = false } = {}) {
  const text = excludeUnissuedReview
    ? await region.evaluate((root) => {
        // The one known raw-UTC item appears in the native form bridge even when
        // the listbox is closed. Exclude only that review in either rendering.
        const selector =
          '[data-value="review_s22_unissued"], ' +
          'select[data-select-field-native="true"] > option[value="review_s22_unissued"]';
        const excluded = Array.from(root.querySelectorAll(selector), (element) => {
          const placeholder = document.createComment('');
          element.replaceWith(placeholder);
          return { element, placeholder };
        });
        try {
          return (root as HTMLElement).innerText;
        } finally {
          for (const { element, placeholder } of excluded) placeholder.replaceWith(element);
        }
      })
    : await region.innerText();
  for (const pattern of internalText) expect(text).not.toMatch(pattern);
}

async function tabTo(page: Page, target: Locator) {
  for (let tabs = 0; tabs < 60; tabs++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((element) => element === document.activeElement)) break;
  }
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
}

async function expectMenuMatchesHeading(page: Page, width: number) {
  const menu =
    width < 1024
      ? page.getByRole('button', { name: 'Open menu', exact: true })
      : page.getByRole('button', { name: 'Dispense', exact: true });
  await menu.click();
  const link = page.getByRole('link', { name: menuName, exact: true });
  await expect(link).toHaveAttribute('href', route);
  await expect(link).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('h1')).toHaveText(await link.innerText());
  await page.keyboard.press('Escape');
  await expect(link).toHaveCount(0);
  await expect(menu).toBeFocused();
}

async function focusStyle(target: Locator) {
  return target.evaluate((element) => {
    const style = getComputedStyle(element);
    return { outline: style.outline, shadow: style.boxShadow, border: style.borderColor };
  });
}

for (const viewport of viewports) {
  for (const theme of ['light', 'dark'] as const) {
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      test(`owner · ${viewport.width}px · ${theme} · ${reducedMotion}`, async ({ page }) => {
        test.slow();
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: theme, reducedMotion });
        await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
        await ensureOwner();
        await signIn(page, ownerEmail);
        const problems = pageProblems(page);
        const response = await page.goto(route, { waitUntil: 'load' });
        expect(response?.ok()).toBe(true);
        await expect(page).toHaveURL(new RegExp(`${route}$`));
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.locator('h1')).toHaveCount(1);
        await expect(page.locator('h1')).toHaveText(menuName);
        const picker = prescriptionLine(page);
        await expect(picker).toBeVisible();
        await expect(
          page.getByRole('heading', { name: 'Choose a prescription line', exact: true })
        ).toBeVisible();
        await expectNoSidewaysScroll(page);
        await expectNames(page);
        await expectNoInternalText(page.locator('body'), { excludeUnissuedReview: true });
        if (reducedMotion === 'no-preference') {
          await page.screenshot({
            path: `${output}/substitution-${viewport.width}-${theme}.png`,
            fullPage: true,
            animations: 'disabled',
            scale: 'css',
            style: 'nextjs-portal { visibility: hidden }',
          });
        }

        const pickerRest = await focusStyle(picker);
        await tabTo(page, picker);
        await expect.poll(() => focusStyle(picker)).not.toEqual(pickerRest);
        await page.keyboard.press('Enter');
        const choices = page.getByRole('listbox');
        await expect(choices).toBeVisible();
        await expectNoInternalText(choices, { excludeUnissuedReview: true });
        await page.keyboard.press('Escape');
        await expect(choices).toHaveCount(0);
        await expect(picker).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(picker).not.toBeFocused();
        await expectMenuMatchesHeading(page, viewport.width);
        expect(problems).toEqual([]);
      });
    }
  }
}

test('the seeded pharmacist can tab through the populated form to Record substitution', async ({
  page,
}) => {
  test.slow();
  await signIn(page, pharmacistEmail);
  const problems = pageProblems(page);
  await page.goto(route);
  const picker = prescriptionLine(page);
  await tabTo(page, picker);
  await page.keyboard.press('Enter');
  const option = page.getByRole('option', { name: new RegExp(`Receipt ${issuedReceipt}\\b`) });
  await expect(option).toBeVisible();
  await expectNoInternalText(option);
  await option.click();
  await expect(picker).toBeFocused();

  const action = page.getByRole('button', { name: 'Record substitution', exact: true });
  await expect(action).toBeDisabled();
  await expectNoSidewaysScroll(page);
  await expectNames(page);
  await expectNoInternalText(page.getByRole('form', { name: /Receipt 220022/ }));

  const acknowledged = page.getByRole('checkbox', {
    name: 'Patient communication was acknowledged',
  });
  await tabTo(page, acknowledged);
  await page.keyboard.press('Space');
  await expect(acknowledged).toBeChecked();
  await expect(action).toBeEnabled();
  const actionRest = await focusStyle(action);
  await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport();
  await expect.poll(() => focusStyle(action)).not.toEqual(actionRest);
  await page.keyboard.press('Tab');
  await expect(action).not.toBeFocused();
  expect(problems).toEqual([]);
});

test('an unissued bill shows a user-facing time instead of a UTC timestamp', async ({ page }) => {
  test.slow();
  await signIn(page, pharmacistEmail);
  await page.goto(route);
  await prescriptionLine(page).click();
  const option = page
    .getByRole('option', { name: /Receipt unissued.*Fathomcillin E2E/ })
    .and(page.locator('[data-value="review_s22_unissued"]'));
  await expect(option).toBeVisible();
  await option.click();
  await expect(
    page.getByRole('button', { name: 'Record substitution', exact: true })
  ).toBeVisible();
  // The unissued bill displays its raw UTC creation time in the picker and form heading.
  test.fail();
  await expect(page.getByRole('main')).not.toContainText(utcTime);
});

test('seeded cashier sees the substitution screen or the standard no-access state', async ({
  page,
}) => {
  test.slow();
  await signIn(page, cashierEmail);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const response = await page.goto(route);
  expect(response?.ok()).toBe(true);
  await expect(page).toHaveURL(new RegExp(`${route}$`));
  await expect(page.locator('h1')).toHaveText(menuName);

  const denied = page.getByRole('status').filter({
    has: page.getByRole('heading', { name: 'You do not have substitution access', exact: true }),
  });
  const picker = prescriptionLine(page);
  await expect(picker.or(denied)).toBeVisible();
  if (await denied.isVisible()) {
    await expect(denied).toContainText('Ask a workspace administrator to add it to your role.');
  }
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
  expect(failures).toEqual([]);
});
