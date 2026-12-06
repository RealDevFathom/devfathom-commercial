import { resolve } from 'node:path';
import {
  expect,
  test as base,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import pg from 'pg';

import { moduleDefinitionForKey } from '../../../src/lib/module-catalog';
import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

const test = base.extend<
  Record<never, never>,
  { ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>> }
>({
  ownerCookies: [
    async ({ browser }, provide, workerInfo) => {
      const baseURL = workerInfo.project.use.baseURL;
      await prepareAccountsPackage(baseURL);
      const context = await browser.newContext({ baseURL });
      const cookies = await (async () => {
        try {
          await signIn(await context.newPage(), 'owner');
          return await context.cookies();
        } finally {
          await context.close();
        }
      })();
      await provide(cookies);
    },
    { scope: 'worker', timeout: 120_000 },
  ],
});

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy seed.');
test.describe.configure({ mode: 'parallel', timeout: 90_000 });
test.use({ isMobile: false, hasTouch: false, deviceScaleFactor: 1, video: 'off' });

const screens = [
  ['account-activity-bridge', 'Account activity bridge', 'Read bridge'],
  ['account-code-reference', 'Account code reference', null],
  ['ap-aging', 'Supplier expense invoice aging', 'Show aging'],
  ['balance-sheet', 'Balance sheet', 'Read balance sheet'],
  ['cash-flow', 'Classified cash-flow projection', 'Show cash flow'],
  ['cheque-maturity', 'Recorded cheque maturity', 'Show cheques'],
  ['fiscal-exceptions', 'Fiscal exception evidence', 'Apply evidence window'],
  ['general-journal', 'General journal vouchers', 'Show vouchers'],
] as const;

type Screen = (typeof screens)[number];
const ownerEmail = 'owner.s2@pharmacy-accounts-e2e.invalid';
const widths = [375, 768, 1024, 1440];
const themes = ['light', 'dark'] as const;
const local = new Set(['localhost', '127.0.0.1', '[::1]']);
const noAccess =
  /Permission required|Financial report access required|Access denied\.|finance permissions must all allow this read|not included in your (?:plan|subscription)|you do not have access/i;
const errorPage =
  /Application error:|Something went wrong|This page could not be found|could not (?:be loaded|be read|load)\. (?:Try again|No stale data)|Enter an active branch ID and real calendar dates/i;

// Match known key/id forms and enum tokens rather than all uppercase copy (PKR, CSV, etc.).
const internalText = [
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:reports|pharmacy|finance|accounting):[a-z][a-z-]+\b/,
  /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|c[a-z0-9]{24}|(?:branch|org|user|entry|document)_[a-z0-9_]{6,})\b/i,
  /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|ADMIN|EMPLOYEE|LIVE|SANDBOX|QUEUED|REJECTED|DEAD|OFF|POSTED|DRAFT|VOIDED|REVERSED|DEBIT|CREDIT|CASH|BANK)\b/,
  /\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|\+00:00)\b|\b\d{1,2}:\d\d(?::\d\d)?(?:\s*[AP]M)?\s+(?:UTC|GMT)\b/i,
];

async function prepareAccountsPackage(baseURL: string | undefined) {
  if (!baseURL || !local.has(new URL(baseURL).hostname)) throw new Error('Use a local S2 app.');
  const url = resolvePharmacyE2eDatabaseUrl();
  if (!local.has(new URL(url).hostname)) throw new Error('Use a local disposable S2 seed.');

  // The counter seed has both actors, but its package does not include these two modules.
  // Add the catalog subscriptions to that synthetic package without changing either role.
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    for (const key of ['pharmacy-finance', 'pharmacy-reports']) {
      const definition = moduleDefinitionForKey(key);
      if (!definition) throw new Error(`Missing catalog module ${key}`);
      await db.query(
        `INSERT INTO platform_modules (id,key,name,category,band,vertical,"routePrefix","updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT (key) DO NOTHING`,
        [
          `s2_${key}`,
          key,
          definition.name,
          definition.category,
          definition.band,
          definition.vertical,
          definition.routePrefix,
        ]
      );
      await db.query(
        `INSERT INTO platform_package_modules (id,"packageId","moduleId")
         SELECT $1,p.id,m.id FROM platform_packages p CROSS JOIN platform_modules m
         WHERE p.id=$2 AND m.key=$3 ON CONFLICT ("packageId","moduleId") DO NOTHING`,
        [`s2_package_${key}`, PHARMACY_E2E.packageId, key]
      );
    }
    // The counter lane's ADMIN is not a system Owner. Seed a distinct synthetic
    // owner and leave the cashier and counter administrator unchanged.
    await db.query(
      `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt")
       VALUES ('role_pharmacy_accounts_s2',$1,'owner','Owner',true,now())
       ON CONFLICT ("organizationId",key) DO NOTHING`,
      [PHARMACY_E2E.organizationId]
    );
    await db.query(
      `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect)
       SELECT 's2_owner_' || grant_rule.capability, owner."organizationId", owner.id, grant_rule.capability, grant_rule.effect
       FROM organization_roles owner JOIN organization_role_permissions grant_rule ON grant_rule."organizationId"=owner."organizationId"
       WHERE owner."organizationId"=$1 AND owner.key='owner' AND owner."isSystem"
         AND grant_rule."organizationRoleId"=$2 AND grant_rule.capability IN ('reports:operational','reports:financial')
       ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
      [PHARMACY_E2E.organizationId, PHARMACY_E2E.roleId]
    );
    const seededOwner = await db.query(
      `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,role,department,title,"updatedAt")
       SELECT 'user_pharmacy_accounts_s2', r."organizationId", r.id, 'S2 Fixture Owner', $1, u.password, 'ADMIN', u.department, 'Owner', now()
       FROM organization_roles r JOIN users u ON u."organizationId"=r."organizationId"
       WHERE u.id=$2 AND r.key='owner' AND r."isSystem"
       ON CONFLICT (id) DO UPDATE SET password=EXCLUDED.password`,
      [ownerEmail, PHARMACY_E2E.adminId]
    );
    expect(seededOwner.rowCount, 'Seed the disposable pharmacy counter workspace first').toBe(1);
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}

async function signIn(page: Page, actor: 'owner' | 'cashier') {
  const email = actor === 'owner' ? ownerEmail : PHARMACY_E2E.cashierEmail;
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('The pharmacy seed credentials are required.');
  await page.goto('/login?callbackUrl=%2Fpharmacy%2Faccounts');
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
  const landing = page.getByRole('heading', { name: 'Accounts', exact: true });
  await expect(landing.or(chooser)).toBeVisible({ timeout: 60_000 });
  if (await chooser.isVisible()) await chooser.click();
  await expect(landing).toBeVisible({ timeout: 60_000 });
}

async function openScreen(page: Page, screen: Screen, owner: boolean) {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('requestfailed', (request) =>
    problems.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`)
  );
  page.on('response', (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`);
  });
  const path = `/pharmacy/accounts/${screen[0]}`;
  const query = new URLSearchParams({
    [screen[0] === 'fiscal-exceptions' ? 'branchId' : 'branch']: PHARMACY_E2E.branchId,
  });
  // Cashier uses the ordinary menu destination with no report query.
  const response = await page.goto(`${path}${owner ? `?${query}` : ''}`);
  expect(new URL(page.url()).pathname).toBe(path);
  return { problems, status: response?.status() };
}

async function assertNamedControls(page: Page) {
  const controls = page
    .locator(
      'button:visible, a[href]:visible, input:not([type=hidden]):visible, select:visible, textarea:visible, [role=button]:visible, [role=link]:visible, [role=textbox]:visible, [role=combobox]:visible, [role=checkbox]:visible, [role=radio]:visible, [role=switch]:visible, [role=spinbutton]:visible, [role=slider]:visible, [role=searchbox]:visible, [role=listbox]:visible'
    )
    .filter({ visible: true })
    .and(page.locator(':not([aria-hidden=true], [aria-hidden=true] *, [inert], [inert] *)'));
  const failures: unknown[] = [];
  for (const control of await controls.all()) {
    try {
      await expect(control).toHaveAccessibleName(/\S/, { timeout: 500 });
    } catch (failure) {
      failures.push(failure);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Unnamed controls');
}

async function assertTabReaches(page: Page, target: Locator) {
  await expect(target).toBeVisible({ timeout: 2_000 });
  const style = (element: Element) => {
    const css = getComputedStyle(element);
    return [
      css.outlineStyle,
      css.outlineWidth,
      css.outlineColor,
      css.boxShadow,
      css.borderColor,
      css.backgroundColor,
    ];
  };
  const before = await target.evaluate(style);
  const visited = new Set<string>();
  let previous = '';
  let repeats = 0;
  for (let i = 0; i < 150; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((element) => element === document.activeElement)) break;
    const focused = await page.evaluate(() => {
      let element = document.activeElement;
      while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
      if (!element) return '';
      const root = element.getRootNode() as Document | ShadowRoot;
      const host = root instanceof ShadowRoot ? root.host.localName : '';
      return `${host}:${Array.from(root.querySelectorAll('*')).indexOf(element)}:${element.localName}`;
    });
    // Chromium exposes the date segments as one active input even while Tab moves inside it.
    if (focused === previous) {
      expect(++repeats, `Tab stuck on ${focused}`).toBeLessThan(12);
    } else {
      expect(visited.has(focused), `Tab cycled at ${focused} before reaching the main action`).toBe(
        false
      );
      visited.add(focused);
      previous = focused;
      repeats = 0;
    }
  }
  await expect(target).toBeFocused();
  expect(await target.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  await expect
    .poll(() => target.evaluate(style), { message: 'Visible keyboard focus treatment' })
    .not.toEqual(before);
}

type Check = 'heading' | 'overflow' | 'names' | 'keyboard' | 'text' | 'load';
type KnownDefect = Partial<Record<Check, string>>;

// Only these checks can fail as expected. A failure in any other check still fails the test.
function knownDefects(screen: Screen[0]): KnownDefect {
  const defects: KnownDefect = {};
  // The account activity H1 drops “bridge” from the menu name.
  if (screen === 'account-activity-bridge') defects.heading = 'Account activity title differs';
  // The account code reference exposes raw account-side enums and its table cannot receive Tab focus.
  if (screen === 'account-code-reference') {
    defects.text = 'Reference shows raw ledger enum values';
    defects.keyboard = 'Read-only reference table is not in the tab order';
  }
  // The cash-flow H1 is shorter than the Accounts menu label.
  if (screen === 'cash-flow') defects.heading = 'Cash flow title differs';
  // The cheque H1 says “Cheques due” instead of matching the Accounts menu.
  if (screen === 'cheque-maturity') defects.heading = 'Cheque maturity title differs';
  // The fiscal register exposes the fixture branch ID and raw integrator mode.
  if (screen === 'fiscal-exceptions') defects.text = 'Fiscal register shows a branch ID and enum';
  return defects;
}

for (const screen of screens) {
  for (const width of widths) {
    for (const theme of themes) {
      test(`owner ${screen[0]} ${width} ${theme}`, async ({ page, ownerCookies }) => {
        await page.context().addCookies(ownerCookies);
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({
          colorScheme: theme,
          reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
        });
        await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
        const { problems, status } = await openScreen(page, screen, true);
        const main = page.getByRole('main');
        await expect(main).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.screenshot({
          path: resolve('qa/pack4/s2', `${screen[0]}-${width}-${theme}.png`),
          fullPage: true,
          animations: 'disabled',
          caret: 'initial',
          // Expand only the internal vertical scroll containers for the full-page capture.
          style:
            '.studio-viewport { height: auto !important; min-height: 100dvh; } .studio-shell:has(#main-content) { height: auto !important; min-height: calc(100dvh - 44px); } #main-content { overflow-y: visible !important; } nextjs-portal { display: none; }',
        });

        const expected = knownDefects(screen[0]);
        const observed = new Map<Check, unknown>();
        async function check(key: Check, assertion: () => Promise<void> | void) {
          try {
            await assertion();
          } catch (failure) {
            observed.set(key, failure);
          }
        }
        await expect(page.locator('h1')).toHaveCount(1);
        await check('heading', () =>
          expect(page.locator('h1')).toHaveText(screen[1], { timeout: 500 })
        );
        await check('overflow', async () => {
          const overflow = await main.evaluate((element) =>
            [document.documentElement, document.body, element].map(
              (surface) => surface.scrollWidth - surface.clientWidth
            )
          );
          expect(
            overflow.every((delta) => delta <= 0),
            `Horizontal overflow: ${overflow}`
          ).toBe(true);
        });
        await check('names', () => assertNamedControls(page));
        await check('text', async () => {
          const visibleText = await page.locator('body').innerText();
          const matches = internalText.flatMap((pattern) => visibleText.match(pattern)?.[0] ?? []);
          expect(matches, 'Visible internal text').toEqual([]);
        });
        // The reference is read-only, so keyboard users should be able to reach its table.
        const action = screen[2]
          ? main.getByRole('button', { name: screen[2], exact: true })
          : main.getByRole('table');
        await check('keyboard', () => assertTabReaches(page, action));
        await check('load', async () => {
          expect(status).toBe(200);
          const body = await main.innerText();
          expect(body).not.toMatch(noAccess);
          expect(body).not.toMatch(errorPage);
          expect(problems).toEqual([]);
        });

        for (const [key, failure] of observed) if (!expected[key]) throw failure;
        // Check the exact set before marking failure so regressions and repaired checks stay visible.
        expect([...observed.keys()].sort()).toEqual(Object.keys(expected).sort());
        if (observed.size) {
          test.fail(true, Object.values(expected).join('; '));
          throw new AggregateError([...observed.values()], 'Known screen contract failures');
        }
      });
    }
  }
}

test('cashier sees the screen or an access refusal on every route', async ({ page, baseURL }) => {
  await prepareAccountsPackage(baseURL);
  await signIn(page, 'cashier');
  for (const screen of screens) {
    await test.step(screen[0], async () => {
      const { status } = await openScreen(page, screen, false);
      const main = page.getByRole('main');
      await expect(main).toBeVisible();
      const denied = await main.getByText(noAccess).count();
      expect.soft(denied ? [200, 403] : [200]).toContain(status);
      await expect.soft(main).not.toContainText(errorPage);
      if (!denied) await expect.soft(main.locator('h1')).toBeVisible();
      else await expect.soft(main.getByText(noAccess).first()).toBeVisible();
    });
  }
});
