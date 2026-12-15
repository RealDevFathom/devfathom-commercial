import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { screenOwner, screenOrigin } from './screen-owner';

const fixture = screenOwner('s19', [
  'pharmacy:manage',
  'pharmacy:counter',
  'reports:operational',
  'reports:financial',
]);
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');

const screens = [
  {
    path: 'branches',
    name: 'Branch assignments',
    action: 'Assign',
    denied: 'This screen is not open to your role',
  },
  {
    path: 'cameras/privacy',
    name: 'Camera privacy',
    action: 'Save retention',
    denied: 'Permission required',
  },
  {
    path: 'counters',
    name: 'Counter computers',
    action: 'Connect card machine',
    actionRole: 'link',
    denied: /Only a workspace administrator can enrol/,
  },
  {
    path: 'counters/card-machine',
    name: 'Connect card machine',
    action: 'Use built-in fake machine',
    denied: 'Pharmacy administrator access required',
  },
  {
    path: 'data-export',
    name: 'Download my data',
    action: 'Download my data',
    denied: 'Only the pharmacy owner can export all data',
  },
  {
    path: 'one-pharmacist-per-shift',
    name: 'One pharmacist per shift',
    action: /^Turn “One pharmacist per shift” (on|off)$/,
    denied: 'Only the pharmacy owner can open this',
  },
] as const;

const viewports = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
];

const controls =
  'button, a[href], input:not([type="hidden"]), select, textarea, [contenteditable="true"], ' +
  ':is([role="button"], [role="link"], [role="checkbox"], [role="combobox"], [role="listbox"], ' +
  '[role="radio"], [role="slider"], [role="spinbutton"], [role="switch"], [role="textbox"])';
const routeError =
  /Something went wrong|Application error|could not be (shown|loaded|read)|could not be recorded/i;
const seedId = /\b(?:org|user|role|branch|perm|pba|loc)_[a-z\d_]+\b/;
const opaqueId = /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|c[a-z0-9]{24})\b/i;
const permissionKey = /\b[a-z][a-z-]+:[a-z][a-z-]+(?::[a-z][a-z-]+)*\b/;
const utcTime =
  /\b\d{4}-\d\d-\d\dT\d\d:\d\d[^\s]*Z\b|\b\d\d?:\d\d(?::\d\d)?\s*(?:UTC|GMT|\+00:00)\b/i;
const enums = [
  ...readFileSync(resolve('prisma/schema.prisma'), 'utf8').matchAll(/^enum \w+ \{\n([\s\S]*?)^}/gm),
]
  .flatMap(([, lines]) =>
    [...lines!.matchAll(/^  ([A-Z][A-Z\d_]*)\s*$/gm)].map(([, value]) => value)
  )
  // These are intentionally localized for display using the same standard abbreviation.
  .filter((value) => value !== 'PKR' && value !== 'PIN' && value !== 'CSV' && value !== 'ZIP');
const enumToken = new RegExp(
  `\\b(?:${[...new Set(enums)].join('|')}|[A-Z][A-Z\\d]*(?:_[A-Z\\d]+)+)\\b`
);

async function login(page: Page, origin: string, email: string | undefined) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set the disposable pharmacy E2E login variables.');
  await page.goto(`${origin}/login`);
  const field = page.locator('input[name="password"]');
  // The toggle only works after hydration. Do not submit before handlers are attached.
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(field).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 45_000 });
  await page.getByLabel('Email').fill(email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/, { timeout: 45_000 });
}

function observeErrors(page: Page) {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('requestfailed', (request) =>
    errors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`)
  );
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

async function tabTo(page: Page, action: Locator) {
  await expect(action).toBeEnabled();
  // Native date inputs take several Tab stops without changing document.activeElement.
  const tabBudget = (await page.locator(controls).count()) * 4 + 10;
  for (let i = 0; i < tabBudget; i++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((el) => el === document.activeElement)) {
      await expect(action).toBeFocused();
      await expect(action).toBeInViewport();
      const hasRing = await action.evaluate((el) => {
        const style = getComputedStyle(el);
        return (
          el.matches(':focus-visible') &&
          style.outlineStyle !== 'none' &&
          Number.parseFloat(style.outlineWidth) > 0 &&
          !['transparent', 'rgba(0, 0, 0, 0)'].includes(style.outlineColor)
        );
      });
      expect(hasRing, 'the main action has a visible Studio focus outline').toBe(true);
      return;
    }
  }
  await expect(
    action,
    'Tab reaches the main action without cycling or getting trapped'
  ).toBeFocused();
}

async function configureOwnerFixture(origin: string, id: string) {
  await fixture.setup(origin, async (client) => {
    // Fresh seeds have no camera hardware. Enroll an inert row so the owner can Tab to
    // Save retention. This spec never clicks it or connects to a gateway.
    await client.query(
      `INSERT INTO camera_gateways (id, "organizationId", "branchId", name, "gatewaySecretHash", "baseUrl", "updatedAt")
         VALUES ($1, $2, $3, 'Synthetic camera gateway', $1, 'https://gateway.invalid', now())`,
      [id, PHARMACY_E2E.organizationId, PHARMACY_E2E.branchId]
    );
  });
}

test.describe('S19 settings', () => {
  test.describe.configure({ mode: 'default' });
  test.beforeAll(({ browserName }, testInfo) => {
    test.skip(
      browserName !== 'chromium' || testInfo.project.use.isMobile === true,
      'The desktop project owns the four-width screenshot matrix.'
    );
  });

  test.describe('owner', () => {
    let storageState: Awaited<ReturnType<BrowserContext['storageState']>>;
    const gateway = randomUUID();
    let fixtureCreated = false;

    test.beforeAll(async ({ browser, baseURL }) => {
      test.setTimeout(120_000);
      const origin = screenOrigin(baseURL, true);
      await configureOwnerFixture(origin, gateway);
      fixtureCreated = true;
      const context = await browser.newContext({ baseURL: origin });
      try {
        await login(await context.newPage(), origin, fixture.email);
        storageState = await context.storageState();
      } finally {
        await context.close();
      }
    });

    test.afterAll(async () => {
      if (fixtureCreated)
        await fixture.teardown(async (client) => {
          await client.query(
            'DELETE FROM camera_gateways WHERE id = $1 AND "organizationId" = $2',
            [gateway, PHARMACY_E2E.organizationId]
          );
        });
    });

    for (const screen of screens) {
      for (const viewport of viewports) {
        for (const theme of ['light', 'dark'] as const) {
          test(`${screen.path} at ${viewport.width}px in ${theme}`, async ({
            browser,
            baseURL,
          }) => {
            test.setTimeout(90_000);
            const context = await browser.newContext({
              storageState,
              viewport,
              colorScheme: theme,
            });
            try {
              await context.addInitScript((theme) => localStorage.setItem('theme', theme), theme);
              const page = await context.newPage();
              const errors = observeErrors(page);
              const target = `${screenOrigin(baseURL, true)}/pharmacy/settings/${screen.path}`;
              const response = await page.goto(target);
              expect(response?.ok()).toBe(true);
              await expect(page).toHaveURL(target);
              await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
              const canvas = page.locator('#main-content');
              const action = canvas.getByRole(
                'actionRole' in screen ? screen.actionRole : 'button',
                {
                  name: screen.action,
                  exact: true,
                }
              );
              await expect(action).toBeVisible();
              if (screen.path === 'counters') {
                await expect(canvas.getByRole('heading', { name: 'This computer' })).toBeVisible();
              }

              await expect.soft(page.locator('h1')).toHaveCount(1);
              await expect.soft(page.locator('h1')).toHaveText(screen.name);
              await expect.soft(canvas.getByText(routeError)).toHaveCount(0);
              const widths = await page.evaluate(() =>
                [
                  document.documentElement,
                  document.body,
                  document.querySelector('#main-content')!,
                ].map((el) => el.scrollWidth - el.clientWidth)
              );
              // Shared SelectField and Switch keep hidden native form bridges.
              // Their visible combobox and switch still need accessible names.
              for (const control of await page
                .locator(
                  `:is(${controls}):visible:not([data-select-field-native][aria-hidden="true"], input[aria-hidden="true"][tabindex="-1"])`
                )
                .all()) {
                await expect.soft(control).toHaveAccessibleName(/\S/, { timeout: 500 });
              }
              const text = await page.evaluate(() => {
                // The Studio styles uppercase some public labels (e.g. Pharmacy).
                // Check rendered text with its authored case to detect raw enums.
                const style = document.createElement('style');
                style.textContent = '* { text-transform: none !important; }';
                document.head.append(style);
                try {
                  return document.body.innerText;
                } finally {
                  style.remove();
                }
              });
              for (const token of [
                /\b(?:undefined|null|NaN)\b/,
                seedId,
                opaqueId,
                permissionKey,
                enumToken,
                utcTime,
              ]) {
                expect
                  .soft(text.match(token)?.[0], 'visible text must not contain internal tokens')
                  .toBeUndefined();
              }

              // The shell scrolls internally. Expand only its vertical bounds during capture
              // so Playwright's full-page screenshot includes the entire settings canvas.
              await page.screenshot({
                path: resolve(
                  'qa/pack4/s19',
                  `${screen.path.replace('/', '-')}-${viewport.width}-${theme}.png`
                ),
                fullPage: true,
                animations: 'disabled',
                style:
                  '.studio-viewport, .studio-shell { height: auto !important; min-height: 100dvh; } nextjs-portal { display: none !important; }',
              });
              await tabTo(page, action);
              await page.emulateMedia({ reducedMotion: 'reduce' });
              await expect(action).toBeVisible();
              expect(errors, 'no console, runtime, HTTP, or network errors').toEqual([]);
              if (
                screen.path === 'data-export' &&
                viewport.width === 375 &&
                !test.info().errors.length
              ) {
                // The export-history Action header escapes its scroll wrapper and widens the 375px canvas.
                test.fail();
              }
              expect
                .soft(widths, 'document, body, and canvas stay within the viewport')
                .toEqual([0, 0, 0]);
            } finally {
              await context.close();
            }
          });
        }
      }
    }
  });

  test('cashier opens each screen or sees its access notice', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const origin = screenOrigin(baseURL, true);
    await login(page, origin, PHARMACY_E2E.cashierEmail);
    for (const screen of screens) {
      await test.step(screen.path, async () => {
        const routePage = await context.newPage();
        try {
          const target = `${origin}/pharmacy/settings/${screen.path}`;
          const errors = observeErrors(routePage);
          const response = await routePage.goto(target);
          expect(response?.ok()).toBe(true);
          const canvas = routePage.locator('#main-content');
          const opened = canvas.getByRole('heading', { level: 1, name: screen.name, exact: true });
          const denied = canvas.getByText(screen.denied, { exact: true });
          const disabledModule = canvas.getByRole('heading', {
            name: 'This module is not enabled',
          });
          await expect(opened.or(denied).or(disabledModule).first()).toBeVisible();
          await expect(routePage).toHaveURL(target);
          await expect(canvas.getByText(routeError)).toHaveCount(0);
          expect(errors).toEqual([]);
        } finally {
          await routePage.close();
        }
      });
    }
  });
});
