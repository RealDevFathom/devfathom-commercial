import { expect, test, type Locator, type Page } from '@playwright/test';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import {
  PharmacySopCaptureSource,
  PharmacySopRecordType,
  RestaurantSopAssigneeTargetType,
  RestaurantSopOccurrenceStatus,
  RestaurantSopRecurrenceFrequency,
  RestaurantSopTemplateStatus,
  RestaurantSopVerificationAction,
} from '../../../src/generated/prisma/enums';
import { PHARMACY_E2E as seed } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');

const screen = { url: '/pharmacy/sop', menuName: 'Procedures' };
const viewports = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
];
const noAccess = 'Procedures are not available to you';
const notAssigned = 'You are not assigned to a pharmacy branch';
const loadError = 'Procedures could not be loaded';
const mainAction = 'Turn on procedures';
const fixtureId = 'pharmacy_sop_s21';
const { adminId, organizationId, branchId } = seed;

async function setupOwner(db: pg.Client, ownerEmail: string, remove = false) {
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
    if (remove) {
      await db.query('DELETE FROM pharmacy_branch_assignments WHERE id = $1 AND "userId" = $2', [
        fixtureId,
        adminId,
      ]);
      await db.query('DELETE FROM user_permission_overrides WHERE id = $1 AND "userId" = $2', [
        fixtureId,
        adminId,
      ]);
    } else {
      const actor = await db.query(
        'SELECT id FROM users WHERE id = $1 AND "organizationId" = $2 AND email = $3 AND role = \'ADMIN\'',
        [adminId, organizationId, ownerEmail]
      );
      expect(actor.rowCount, 'the synthetic counter owner must already be seeded').toBe(1);
      // The counter owner seed has no SOP grant or branch assignment. Add just the setup
      // capability and one synthetic assignment, leaving existing permissions and cashier intact.
      await db.query(
        `INSERT INTO user_permission_overrides
           (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
         VALUES ($1, $2, $3, 'sop:manage', 'ALLOW', 'S21 synthetic owner fixture', now())
         ON CONFLICT ("userId", capability) DO NOTHING`,
        [fixtureId, organizationId, adminId]
      );
      await db.query(
        `INSERT INTO pharmacy_branch_assignments
           (id, "organizationId", "userId", "branchId", "updatedAt")
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT ("organizationId", "branchId", "userId") DO NOTHING`,
        [fixtureId, organizationId, adminId, branchId]
      );
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function signIn(page: Page, baseURL: string | undefined, email: string) {
  if (!baseURL || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseURL).hostname)) {
    throw new Error('S21 sign-in requires a loopback application server.');
  }
  await page.goto('/login');
  const password = page.getByLabel('Password', { exact: true });
  // Wait for the client form to hydrate before submitting credentials.
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(password).toHaveAttribute('type', 'text');
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await password.fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const destination = /\/(dashboard|pharmacy)(?:[/?#]|$)/;
  await expect
    .poll(
      async () => destination.test(new URL(page.url()).pathname) || (await workspace.isVisible()),
      {
        timeout: 90_000,
        message: 'Sign-in reaches the pharmacy workspace or its chooser',
      }
    )
    .toBe(true);
  if (await workspace.isVisible()) await workspace.click();
  await expect(page).toHaveURL(destination, { timeout: 30_000 });
}

function collectLoadFailures(page: Page) {
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(message.text());
  });
  page.on('requestfailed', (request) => {
    const error = request.failure()?.errorText;
    const pathname = new URL(request.url()).pathname;
    // The router cancels speculative requests for other pages when its prefetch queue changes.
    if (
      error === 'net::ERR_ABORTED' &&
      request.headers()['next-router-prefetch'] === '1' &&
      pathname !== screen.url &&
      !request.isNavigationRequest()
    )
      return;
    failures.push(`${request.method()} ${pathname}: ${error}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      failures.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  return failures;
}

const forbiddenCopy = {
  'permission key': /\b(?:sop|pharmacy|reports|admin):(?:[a-z][\w-]*|\*)(?![\w-])/i,
  'internal ID':
    /\b(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|c[a-z0-9]{24}|[a-z]+_(?:pharmacy_counter_e2e|pharmacy_sop_s21)[a-z0-9_]*)\b/i,
  'raw empty value': /\b(?:undefined|null|NaN)\b/,
  'raw SOP enum': new RegExp(
    `\\b(?:${[
      PharmacySopCaptureSource,
      PharmacySopRecordType,
      RestaurantSopAssigneeTargetType,
      RestaurantSopOccurrenceStatus,
      RestaurantSopRecurrenceFrequency,
      RestaurantSopTemplateStatus,
      RestaurantSopVerificationAction,
    ]
      .flatMap(Object.values)
      .join('|')})\\b`
  ),
  'UTC timestamp':
    /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|\+00:?00)|\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\s*(?:UTC|GMT)\b)/i,
};

async function captureScreen(page: Page, width: number, theme: string) {
  const scrolls = await page
    .getByRole('main')
    .evaluate((main) => main.scrollHeight > main.clientHeight);
  // Full-page screenshots do not expand nested scroll containers. Expand only the
  // Studio canvas for the capture; keyboard and layout checks use the real viewport.
  const expand = scrolls
    ? '.studio-viewport, .studio-shell { height: auto !important; } .studio-canvas { overflow: visible !important; }'
    : '';
  await page.screenshot({
    path: `qa/pack4/s21/sop-${width}-${theme}.png`,
    fullPage: true,
    animations: 'disabled',
    style: `${expand} nextjs-portal { display: none !important; }`,
  });
}

async function expectNames(page: Page) {
  const roleControls = page
    .getByRole('button')
    .or(page.getByRole('link'))
    .or(page.getByRole('tab'))
    .or(page.getByRole('combobox'))
    .or(page.getByRole('listbox'))
    .or(page.getByRole('textbox'))
    .or(page.getByRole('searchbox'))
    .or(page.getByRole('spinbutton'))
    .or(page.getByRole('checkbox'))
    .or(page.getByRole('radio'))
    .or(page.getByRole('switch'))
    .or(page.getByRole('slider'));
  // Native time, date and file inputs do not always expose a role. The non-interactive,
  // ARIA-hidden SelectField submission bridges aren't fields users can encounter.
  const nativeFields = page.locator(
    ':is(input:not([type="hidden"]), select, textarea):not([aria-hidden="true"][tabindex="-1"])'
  );
  const controls = await roleControls.or(nativeFields).filter({ visible: true }).all();
  for (const control of controls) await expect.soft(control).toHaveAccessibleName(/\S/);
}

function indicator(action: Locator) {
  return action.evaluate((element) => {
    const { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor } =
      getComputedStyle(element);
    return { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor };
  });
}

async function expectKeyboardAction(page: Page, action: Locator) {
  await expect(action).toBeEnabled();
  const restingIndicator = await indicator(action);
  // Bound the walk by the actual page controls, not a hardcoded desktop tab count.
  const limit = await page
    .locator(
      'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=true]'
    )
    .count();
  for (
    let i = 0;
    i < limit && !(await action.evaluate((el) => el === document.activeElement));
    i++
  ) {
    await page.keyboard.press('Tab');
  }
  await expect.soft(action, 'Tab reaches the primary action').toBeFocused();
  if (!(await action.evaluate((el) => el === document.activeElement))) return;
  await expect.soft(action).toBeInViewport();
  await expect.soft(action).toHaveJSProperty('disabled', false);
  expect.soft(await action.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
  await expect.soft
    .poll(() => indicator(action), { message: 'Keyboard focus changes the visible indicator' })
    .not.toEqual(restingIndicator);
  await page.keyboard.press('Tab');
  await expect.soft(action, 'Tab is not trapped on the primary action').not.toBeFocused();
}

test.describe('Procedures screen (S21)', () => {
  // The matrix sets its own sizes and is captured once.
  test.skip(({ isMobile }) => isMobile, 'The desktop project supplies the entire viewport matrix.');
  test.use({ timezoneId: 'Asia/Karachi' });

  test('owner can use the Procedures screen across the Studio matrix', async ({
    page: login,
    context,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const ownerEmail = process.env.PHARMACY_E2E_ADMIN_EMAIL!;
    const url = new URL(resolvePharmacyE2eDatabaseUrl());
    if (
      process.env.STAGING_DEMO_SEED === '1' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !ownerEmail?.endsWith('.invalid')
    )
      throw new Error(
        'S21 fixture requires a disposable loopback database and a synthetic owner email.'
      );

    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    try {
      const role = await db.query(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
      );
      expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      await setupOwner(db, ownerEmail);
      try {
        await signIn(login, baseURL, ownerEmail);
        await login.close();
        for (const viewport of viewports) {
          for (const theme of ['light', 'dark'] as const) {
            for (const reducedMotion of ['no-preference', 'reduce'] as const) {
              await test.step(`${viewport.width}px, ${theme}, motion ${reducedMotion}`, async () => {
                const page = await context.newPage();
                try {
                  const failures = collectLoadFailures(page);
                  await page.setViewportSize(viewport);
                  await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
                  await page.emulateMedia({ colorScheme: theme, reducedMotion });
                  const response = await page.goto(screen.url);
                  expect(response?.ok()).toBe(true);
                  const action = page.getByRole('button', { name: mainAction, exact: true });
                  await expect(action).toBeVisible({ timeout: 30_000 });
                  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                  await expect.soft(page.locator('h1')).toHaveCount(1);
                  await expect.soft(page.locator('h1')).toHaveText(screen.menuName);
                  expect
                    .soft(
                      await page.evaluate(() =>
                        Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
                      )
                    )
                    .toBeLessThanOrEqual(viewport.width);
                  await expectNames(page);
                  const copy = await page.locator('body').innerText();
                  for (const [kind, pattern] of Object.entries(forbiddenCopy)) {
                    expect
                      .soft(copy, `visible text must not contain a ${kind}`)
                      .not.toMatch(pattern);
                  }
                  if (reducedMotion === 'no-preference') {
                    await captureScreen(page, viewport.width, theme);
                  }
                  await expectKeyboardAction(page, action);
                  expect.soft(failures, 'console errors and failed requests').toEqual([]);
                } finally {
                  await page.close();
                }
              });
            }
          }
        }
      } finally {
        await setupOwner(db, ownerEmail, true);
      }
    } finally {
      await db.end();
    }
  });

  test('cashier reaches Procedures or its standard no-access screen without errors', async ({
    page: login,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await signIn(login, baseURL, seed.cashierEmail);
    await login.close();
    const page = await context.newPage();
    const failures = collectLoadFailures(page);
    const response = await page.goto(screen.url);
    expect(response?.ok()).toBe(true);
    await expect(page).toHaveURL(/\/pharmacy\/sop$/);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: screen.menuName })).toBeVisible();
    const denied = main.getByRole('heading', { name: noAccess, exact: true });
    const workspace = main.getByRole('combobox', { name: 'Branch', exact: true });
    await expect(denied.or(workspace)).toBeVisible({ timeout: 30_000 });
    await expect(
      main.getByRole('heading', { name: new RegExp(`^(?:${loadError}|${notAssigned})$`) })
    ).toHaveCount(0);
    await expect(main.getByRole('alert')).toHaveCount(0);
    expect(failures, 'console errors and failed requests').toEqual([]);
  });
});
