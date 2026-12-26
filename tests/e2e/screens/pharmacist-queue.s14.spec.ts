import {
  expect,
  test as base,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { resolve } from 'node:path';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

type OwnerCookies = Awaited<ReturnType<BrowserContext['cookies']>>;
const test = base.extend<{ ownerCookies: OwnerCookies }>({
  ownerCookies: async ({}, provide) => {
    await provide(ownerCookies);
  },
});
let ownerCookies: OwnerCookies;
let ownerDb: pg.Client | undefined;
let createdRoleId: string | undefined;

test.beforeAll(async ({ browser }, workerInfo) => {
  test.setTimeout(120_000);
  await provisionOwner(workerInfo.project.use.baseURL);
  const context = await browser.newContext({ baseURL: workerInfo.project.use.baseURL });
  try {
    await signIn(await context.newPage(), ownerEmail);
    ownerCookies = await context.cookies();
  } finally {
    await context.close();
  }
});

test.afterAll(async () => {
  if (!ownerDb) return;
  const db = ownerDb;
  try {
    await inFixtureTenant(db, async () => {
      const org = PHARMACY_E2E.organizationId;
      await db.query('DELETE FROM users WHERE "organizationId"=$1 AND id=$2 AND email=$3', [
        org,
        ownerUserId,
        ownerEmail,
      ]);
      if (createdRoleId) {
        await db.query(
          'DELETE FROM organization_role_permissions WHERE "organizationId"=$1 AND "organizationRoleId"=$2 AND id=$3',
          [org, createdRoleId, ownerPermissionId]
        );
        await db.query(
          'DELETE FROM organization_roles WHERE "organizationId"=$1 AND key=$2 AND id=$3',
          [org, 'owner', createdRoleId]
        );
      }
    });
  } finally {
    await db.end();
  }
});

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the isolated pharmacy browser seed.');
test.describe.configure({ mode: 'default', timeout: 120_000 });
test.use({ isMobile: false, hasTouch: false, deviceScaleFactor: 1 });

const route = '/pharmacy/pharmacist-queue';
const menuName = 'Pharmacist queue';
const ownerUserId = 'user_pharmacy_s14_owner';
const ownerRoleId = 'role_pharmacy_s14_owner';
const ownerPermissionId = 'permission_pharmacy_s14_dispense';
const ownerEmail = 's14.owner@pharmacy-counter-e2e.devfathom.invalid';
const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const localHosts = ['localhost', '127.0.0.1', '[::1]'];

const internalText = [
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:pharmacy|reports|finance|inventory|orders|sop|admin|team)[:.][a-z][a-z-]*(?:[:.][a-z][a-z-]*)*\b/,
  /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|c[a-z0-9]{24}|(?:org|user|branch|sale|prescription|review|medicine|patient|prescriber)_[a-z0-9_]{6,})\b/i,
  /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|VERIFY|CLARIFY|REFUSE|OVERRIDE|COUNSEL|SIGN|ADMIN|EMPLOYEE|ACTIVE|PENDING)\b/,
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z\b|\+00:00)|\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\s*(?:UTC|GMT)\b/i,
];

async function provisionOwner(baseURL: string | undefined) {
  if (!baseURL || !localHosts.includes(new URL(baseURL).hostname)) {
    throw new Error('Use a local pharmacy app for S14.');
  }
  const databaseUrl = resolvePharmacyE2eDatabaseUrl();
  if (
    process.env.STAGING_DEMO_SEED === '1' ||
    !localHosts.includes(new URL(databaseUrl).hostname)
  ) {
    throw new Error('Use a local disposable pharmacy seed for S14.');
  }

  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    const { rows } = await db.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    // The desktop and mobile projects share this synthetic identity. Keep one
    // fixture lifecycle active at a time, including teardown.
    await db.query('SELECT pg_advisory_lock(hashtext($1))', [
      `${PHARMACY_E2E.organizationId}:${ownerUserId}`,
    ]);
    createdRoleId = await inFixtureTenant(db, async () => {
      const org = PHARMACY_E2E.organizationId;
      const insertedRole = await db.query<{ id: string }>(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt")
         VALUES ($1,$2,'owner','Owner',true,now())
         ON CONFLICT ("organizationId",key) DO NOTHING RETURNING id`,
        [ownerRoleId, org]
      );
      const created = insertedRole.rows[0]?.id;
      // Only a role created by this spec receives the clinical grant.
      if (created) {
        await db.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect)
           VALUES ($1,$2,$3,'pharmacy:dispense','ALLOW')`,
          [ownerPermissionId, org, created]
        );
      }
      const owner = await db.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,role,department,title,"updatedAt")
         SELECT $4,owner."organizationId",owner.id,'S14 Fixture Owner',$1,
                admin.password,'ADMIN',admin.department,'Owner',now()
         FROM organization_roles owner JOIN users admin ON admin."organizationId"=owner."organizationId"
         WHERE admin.id=$2 AND owner."organizationId"=$3 AND owner.key='owner' AND owner."isSystem"`,
        [ownerEmail, PHARMACY_E2E.adminId, org, ownerUserId]
      );
      expect(owner.rowCount, 'seeded counter administrator and fixture owner role').toBe(1);
      return created;
    });
    ownerDb = db;
  } catch (error) {
    await db.end();
    throw error;
  }
}

async function inFixtureTenant<T>(db: pg.Client, run: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('app.current_organization_id', $1, true)", [
      PHARMACY_E2E.organizationId,
    ]);
    const result = await run();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required.');
  await page.goto('/login');
  // The password toggle only works after the client sign-in form hydrates.
  const field = page.getByLabel('Password', { exact: true });
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(field).toHaveAttribute('type', 'text');
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/(?:dashboard|pharmacy)(?:[/?#]|$)/, { timeout: 80_000 });
}

function observeLoad(page: Page) {
  const errors: string[] = [];
  const failed: string[] = [];
  const unsuccessful: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    failed.push(`${request.method()} ${request.url()} — ${request.failure()?.errorText}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) unsuccessful.push(`${response.status()} ${response.url()}`);
  });
  return { errors, failed, unsuccessful };
}

async function assertNamedControls(page: Page) {
  // Include an explicit selector for native inputs without an implicit ARIA role (e.g. password).
  const controls = page
    .getByRole('button')
    .or(page.getByRole('link'))
    .or(page.getByRole('textbox'))
    .or(page.getByRole('searchbox'))
    .or(page.getByRole('checkbox'))
    .or(page.getByRole('radio'))
    .or(page.getByRole('switch'))
    .or(page.getByRole('combobox'))
    .or(page.getByRole('listbox'))
    .or(page.getByRole('slider'))
    .or(page.getByRole('spinbutton'))
    .or(page.locator('input:not([type="hidden"]):not([aria-hidden="true"]):visible'));
  expect(await controls.count()).toBeGreaterThan(0);
  for (const control of await controls.all()) {
    await expect(control).toHaveAccessibleName(/\S/);
  }
}

function focusStyle(action: Locator) {
  return action.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      outline: style.outlineStyle === 'none' ? null : style.outline,
      shadow: style.boxShadow,
      border: style.borderColor,
      background: style.backgroundColor,
    };
  });
}

async function assertKeyboardAction(page: Page, action: Locator) {
  const unfocused = await focusStyle(action);
  for (let tabs = 0; tabs < 100; tabs++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((element) => document.activeElement === element)) break;
    const cycle = await page.evaluate(() => {
      const key = 's14TabStops';
      const state = window as unknown as Record<string, Set<Element>>;
      const stops = (state[key] ??= new Set<Element>());
      const active = document.activeElement;
      if (!active || stops.has(active)) return true;
      stops.add(active);
      return false;
    });
    expect(cycle, 'focus must not cycle before the primary action').toBe(false);
  }
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport();
  expect(await action.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  await expect.poll(() => focusStyle(action)).not.toEqual(unfocused);
}

for (const width of widths) {
  for (const theme of themes) {
    test(`owner pharmacist queue at ${width}px in ${theme}`, async ({
      context,
      ownerCookies,
    }, testInfo) => {
      const height = width === 375 ? 812 : width === 768 ? 1024 : 900;
      await context.addInitScript((value) => window.localStorage.setItem('theme', value), theme);
      await context.addCookies(ownerCookies);
      const screen = await context.newPage();
      await screen.setViewportSize({ width, height });
      await screen.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      const load = observeLoad(screen);
      expect((await screen.goto(route))?.status()).toBe(200);
      await expect(screen).toHaveURL(new RegExp(`${route}$`));
      const main = screen.getByRole('main');
      const empty = main.getByRole('heading', { name: 'Queue clear', exact: true });
      const waiting = main.getByRole('heading', { name: 'Waiting', exact: true });
      await expect(empty.or(waiting)).toBeVisible({ timeout: 30_000 });
      const action = (await empty.isVisible())
        ? main.getByRole('link', { name: 'Go to Counter', exact: true })
        : main.locator('button[aria-current="true"]');
      await expect(action).toBeVisible();
      await expect(screen.locator('html')).toHaveAttribute('data-theme', theme);
      await screen.evaluate(() => document.fonts.ready);

      if (testInfo.project.name === 'chromium-desktop') {
        await screen.screenshot({
          path: resolve('qa/pack4/s14', `pharmacist-queue-${width}-${theme}.png`),
          fullPage: true,
          animations: 'disabled',
          caret: 'hide',
        });
      }

      await expect(screen.locator('h1')).toHaveCount(1);
      await expect(
        screen.getByRole('heading', { level: 1, name: menuName, exact: true })
      ).toBeVisible();
      const overflows = await screen.evaluate(() => {
        const main = document.querySelector('main');
        return [document.documentElement, document.body, ...(main ? [main] : [])].map(
          (element) => element.scrollWidth - element.clientWidth
        );
      });
      for (const overflow of overflows) expect(overflow).toBeLessThanOrEqual(0);
      await assertNamedControls(screen);
      await assertKeyboardAction(screen, action);

      const visibleText = await screen.locator('body').innerText();
      for (const pattern of internalText) expect(visibleText).not.toMatch(pattern);
      expect(load).toEqual({ errors: [], failed: [], unsuccessful: [] });
    });
  }
}

test('cashier gets a usable pharmacist queue or the standard refusal, never an error', async ({
  page,
  context,
}) => {
  await signIn(page, PHARMACY_E2E.cashierEmail);
  const screen = await context.newPage();
  const crashes: string[] = [];
  screen.on('pageerror', (error) => crashes.push(error.message));
  expect((await screen.goto(route))?.status()).toBeLessThan(400);
  await expect(screen).toHaveURL(new RegExp(`${route}$`));
  await expect(
    screen.getByRole('heading', { name: menuName, level: 1, exact: true })
  ).toBeVisible();
  const main = screen.getByRole('main');
  const refused = main.getByRole('heading', {
    name: 'You do not have pharmacist review access',
    exact: true,
  });
  const ready = main.getByRole('heading', { name: /^(Queue clear|Waiting)$/ });
  await expect(ready.or(refused)).toBeVisible({ timeout: 30_000 });
  await expect(main.getByRole('alert')).toHaveCount(0);
  await expect(main.getByText('Review queue could not be loaded', { exact: true })).toHaveCount(0);
  expect(crashes).toEqual([]);
});

async function openSyntheticReview(context: BrowserContext, ownerCookies: OwnerCookies) {
  await context.addCookies(ownerCookies);
  const screen = await context.newPage();
  // Use the real owner read as a guard and only replace that response with a synthetic review.
  // Never send a decision mutation while testing the draft controls.
  await screen.route('**/api/trpc/pharmacyDispensing.decideReview*', (request) => request.abort());
  await screen.route(/\/api\/trpc\/pharmacyDispensing\.reviewQueue\?/, async (request) => {
    const response = await request.fetch();
    const [entry] = (await response.json()) as [
      { result?: { data: { json: { currentUserId: string; items: unknown[] } } } },
    ];
    if (!response.ok() || !entry.result) {
      await request.fulfill({ response });
      return;
    }
    entry.result.data = {
      json: {
        currentUserId: entry.result.data.json.currentUserId,
        items: [
          {
            id: 'review_pharmacy_s14_fixture',
            requestedByUserId: PHARMACY_E2E.cashierId,
            release: 'in review',
            awaitingReview: true,
            billStatus: 'OPEN',
            line: {
              medicine: { productName: 'Sample medicine' },
              directions: 'Sample directions for visual testing only.',
              prescription: {
                patient: { displayName: 'Sample patient' },
                prescriber: { name: 'Sample prescriber' },
              },
            },
            decisions: [
              { id: 'review_pharmacy_s14_decision', kind: 'VERIFY', reason: 'Synthetic note' },
            ],
          },
        ],
      },
    };
    await request.fulfill({ response, json: [entry] });
  });
  await screen.goto(route);
  await expect(screen.getByRole('heading', { name: 'Sample medicine', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  return screen;
}

test('the populated review exposes named draft fields and a visible keyboard path to Sign', async ({
  context,
  ownerCookies,
}) => {
  const screen = await openSyntheticReview(context, ownerCookies);
  const main = screen.getByRole('main');
  await assertKeyboardAction(screen, main.getByRole('button', { name: 'Sign', exact: true }));
  await main.getByRole('button', { name: 'Clarify', exact: true }).press('Enter');
  await expect(main.getByRole('textbox', { name: 'Note back to counter' })).toBeVisible();
  await assertNamedControls(screen);
  await main.getByRole('button', { name: 'Counsel', exact: true }).press('Enter');
  await expect(main.getByRole('checkbox')).toHaveCount(3);
  await assertNamedControls(screen);
});

test('decision history does not display a raw uppercase enum', async ({
  context,
  ownerCookies,
}) => {
  const screen = await openSyntheticReview(context, ownerCookies);
  const history = screen.getByRole('list', { name: 'Decision history' });
  await expect(history.getByText('Synthetic note')).toBeVisible();
  // The decision status pill renders the raw uppercase review kind.
  test.fail();
  expect(await history.innerText()).not.toMatch(internalText[3]);
});
