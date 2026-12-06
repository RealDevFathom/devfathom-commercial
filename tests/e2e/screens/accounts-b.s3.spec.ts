import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { Client } from 'pg';
import { dirname, resolve } from 'node:path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { moduleDefinitionForKey } from '../../../src/lib/module-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed');

type Audit =
  'menu name' | 'overflow' | 'accessible names' | 'internal copy' | 'keyboard' | 'page health';
type Screen = {
  slug: string;
  title: string;
  findings?: Partial<Record<Audit, string>>;
  action: { role: 'button' | 'link' | 'combobox'; name: string | RegExp };
};
// The remaining Accounts routes after accounts-a.s2.spec.ts.
const screens: Screen[] = [
  { slug: 'accounts', title: 'Accounts', action: { role: 'link', name: /^Profit and loss / } },
  {
    slug: 'journal-entry-lookup',
    title: 'Journal entry lookup',
    action: { role: 'button', name: 'Look up exact entry' },
  },
  {
    slug: 'journal-evidence-export',
    title: 'Journal evidence export',
    // The page H1 is “Download account entries”, but the Accounts menu says “Journal evidence export”.
    findings: { 'menu name': 'The heading does not use the Accounts menu name.' },
    action: { role: 'button', name: 'Read authorized page' },
  },
  {
    slug: 'liquidity-kpi',
    title: 'Posted cash coverage',
    action: { role: 'button', name: 'Read coverage' },
  },
  {
    slug: 'profit-loss',
    title: 'Profit and loss',
    action: { role: 'button', name: 'Read profit and loss' },
  },
  {
    slug: 'provider-refunds',
    title: 'Card provider refunds',
    action: { role: 'combobox', name: 'Refund branch' },
  },
  {
    slug: 'tax-profile-review',
    title: 'Tax profile review',
    // The comparison section visibly prints its internal screen identifier.
    findings: { 'internal copy': 'The comparison eyebrow displays an internal identifier.' },
    action: { role: 'button', name: 'Compare recorded evidence' },
  },
  {
    slug: 'trial-balance-control',
    title: 'Trial-balance control',
    action: { role: 'button', name: 'Read control' },
  },
];

const viewports = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
];
const themes = ['light', 'dark'] as const;
type Theme = (typeof themes)[number];
type Viewport = (typeof viewports)[number];
type Credentials = 'owner' | 'cashier';
type State = Awaited<ReturnType<import('@playwright/test').BrowserContext['storageState']>>;

const checkout = resolve('qa/pack4/s3');
const accountsPath = '/pharmacy/accounts';
const pathFor = ({ slug }: Screen) =>
  slug === 'accounts' ? accountsPath : `${accountsPath}/${slug}`;
const ownerEmail = 'owner.s3@pharmacy-accounts-e2e.invalid';
const ownerId = 'user_pharmacy_accounts_s3';
const controlSelector = [
  'button',
  'a[href]',
  'input:not([type=hidden])',
  'select',
  'textarea',
  '[contenteditable=true]',
  '[role=button]',
  '[role=link]',
  '[role=textbox]',
  '[role=searchbox]',
  '[role=spinbutton]',
  '[role=combobox]',
  '[role=listbox]',
  '[role=checkbox]',
  '[role=radio]',
  '[role=switch]',
  '[role=slider]',
].join(', ');

const internalWords = [
  /\b(?:undefined|null|NaN)\b/,
  /\b(?:pharmacy|reports|finance|accounts|module):[a-z][a-z0-9_.:-]*\b/,
  /\b(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|c[a-z\d]{24}|counter_e2e_[a-z\d_]+|pharmacy_e2e_[a-z\d_]+|[a-z\d_]+_pharmacy_counter_e2e(?:_[a-z\d_]+)?)\b/i,
  /\b(?:[A-Z][A-Z\d]+(?:[_-][A-Z\d]+){2,}|[A-Z][A-Z\d]+_[A-Z\d]+|CREDIT|DEBIT|OFF|SANDBOX|QUEUED|REJECTED|DEAD|DRAFT|POSTED|REVERSED|SETTLED|DECLINED|OWED|PENDING|PAID|VOID|CANCELLED|UNMATCHED|MATCHED)\b/,
  /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+]00:00)|\d{1,2}:\d{2}(?::\d{2})?\s*(?:UTC|GMT)(?:[+]00(?::?00)?)?|UTC\s+\d{1,2}:\d{2})\b/,
];
const errorState =
  /^(?:Something went wrong|Application error|Internal Server Error|This page could not be found|Could not load branch refunds\. Please try again\.|Unable to load your branches\.|Entries could not load|Profit and loss could not be read\.|The journal lookup is unavailable\.|The records could not be checked,|Posted-ledger source unavailable|Trial-balance source unavailable|Tax profile evidence could not load\.)/i;
const noAccess =
  /^(?:(?:Finance|Financial report|Procurement) access required|Permission required|This module is not enabled|Access denied\.|You do not have access to this financial report scope\.|Finance read access, card-review permission and counter access at this branch are required\.)/i;

// The counter seed intentionally licenses neither Accounts module and uses an administrator
// role. Add a distinct synthetic Owner only in the disposable database. The original
// counter seed actors and authorization policies stay unchanged.
async function prepareAccountsFixture() {
  if (process.env.STAGING_DEMO_SEED === '1') throw new Error('S3 must not use the demo database.');
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  if (!['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname)) {
    throw new Error('S3 fixture requires a loopback database.');
  }
  const db = new Client({ connectionString });
  await db.connect();
  try {
    const {
      rows: [runtime],
    } = await db.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    if (!runtime || runtime.rolsuper || runtime.rolbypassrls) {
      throw new Error('S3 fixture requires a NOSUPERUSER NOBYPASSRLS runtime role.');
    }
    await db.query('BEGIN');
    await db.query(
      "SELECT set_config('app.is_platform_admin', 'true', true), set_config('app.current_organization_id', '', true)"
    );
    for (const key of ['pharmacy-finance', 'pharmacy-reports']) {
      const entry = moduleDefinitionForKey(key);
      if (!entry) throw new Error('Missing Accounts module in the catalog.');
      await db.query(
        `INSERT INTO platform_modules(id, key, name, category, band, vertical, "routePrefix", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, now()) ON CONFLICT (key) DO NOTHING`,
        [
          `s3-${key}`,
          key,
          entry.name,
          entry.category,
          entry.band,
          entry.vertical,
          entry.routePrefix,
        ]
      );
      await db.query(
        `INSERT INTO platform_package_modules (id, "packageId", "moduleId", enabled)
         SELECT $1, $2, id, true FROM platform_modules WHERE key = $3
         ON CONFLICT ("packageId", "moduleId") DO NOTHING`,
        [`s3-package-${key}`, PHARMACY_E2E.packageId, key]
      );
    }
    await db.query(
      "SELECT set_config('app.is_platform_admin', 'false', true), set_config('app.current_organization_id', $1, true)",
      [PHARMACY_E2E.organizationId]
    );
    await db.query(
      `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt")
       VALUES ('role_pharmacy_accounts_s3',$1,'owner','Owner',true,now())
       ON CONFLICT ("organizationId",key) DO NOTHING`,
      [PHARMACY_E2E.organizationId]
    );
    await db.query(
      `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect)
       SELECT 's3_owner_' || grant_rule.capability, owner."organizationId", owner.id, grant_rule.capability, grant_rule.effect
       FROM organization_roles owner JOIN organization_role_permissions grant_rule
         ON grant_rule."organizationId"=owner."organizationId"
       WHERE owner."organizationId"=$1 AND owner.key='owner' AND owner."isSystem"
         AND grant_rule."organizationRoleId"=$2
         AND grant_rule.capability IN ('pharmacy:counter','pharmacy:manage','reports:operational','reports:financial')
       ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
      [PHARMACY_E2E.organizationId, PHARMACY_E2E.roleId]
    );
    const owner = await db.query(
      `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,password,role,department,title,"updatedAt")
       SELECT $1, r."organizationId", r.id, 'S3 Fixture Owner', $2, u.password, 'ADMIN', u.department, 'Owner', now()
       FROM organization_roles r JOIN users u ON u."organizationId"=r."organizationId"
       WHERE u.id=$3 AND r.key='owner' AND r."isSystem"
       ON CONFLICT (id) DO UPDATE SET password=EXCLUDED.password`,
      [ownerId, ownerEmail, PHARMACY_E2E.adminId]
    );
    if (owner.rowCount !== 1) throw new Error('Seed the disposable pharmacy workspace first.');
    // Synthetic approved records give the Compare action its normal enabled state. No
    // provider is contacted, and the records disappear with the disposable database.
    for (const [version, from, to] of [
      [1, '2026-01-01', '2026-02-01'],
      [2, '2026-02-01', null],
    ] as const) {
      await db.query(
        `INSERT INTO pharmacy_tax_profile_versions
          (id, "organizationId", "branchId", "versionNumber", name, status, "effectiveFrom",
           "effectiveTo", "approvalReference", "approvedAt", "approvedByUserId", "idempotencyKey")
         VALUES ($1, $2, $3, $4, $5, 'PUBLISHED', $6, $7, $8, $6, $9, $1)
         ON CONFLICT ("organizationId", "idempotencyKey") DO NOTHING`,
        [
          `tax-profile-s3-${version}`,
          PHARMACY_E2E.organizationId,
          PHARMACY_E2E.branchId,
          version,
          `Synthetic profile ${version}`,
          from,
          to,
          `Synthetic approval ${version}`,
          ownerId,
        ]
      );
    }
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}

async function signIn(
  browser: Browser,
  baseURL: string | undefined,
  role: Credentials
): Promise<State> {
  if (
    !baseURL ||
    !['127.0.0.1', 'localhost', 'www.localhost'].includes(new URL(baseURL).hostname)
  ) {
    throw new Error('S3 requires a loopback app with a disposable pharmacy E2E seed.');
  }
  const email = role === 'owner' ? ownerEmail : PHARMACY_E2E.cashierEmail;
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Configure the seeded pharmacy E2E credentials.');

  const context = await browser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    await page.goto('/login?callbackUrl=%2Fpharmacy%2Faccounts');
    // The password toggle only responds after the credential form has hydrated.
    await expect(async () => {
      const field = page.getByLabel('Password', { exact: true });
      if ((await field.getAttribute('type')) === 'password') {
        await page.getByRole('button', { name: 'Show password', exact: true }).click();
      }
      await expect(field).toHaveAttribute('type', 'text', { timeout: 1000 });
    }).toPass({ timeout: 20_000 });
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
    const landing = page.getByRole('heading', { name: 'Accounts', exact: true, level: 1 });
    await expect(landing.or(chooser).first()).toBeVisible({ timeout: 60_000 });
    if (await chooser.isVisible()) await chooser.click();
    await expect(landing).toBeVisible({ timeout: 60_000 });
    if (role === 'owner') {
      for (const screen of screens.filter(({ slug }) => slug !== 'accounts')) {
        await expect(
          page.locator(`main a[href="${pathFor(screen)}"]`).getByText(screen.title, { exact: true })
        ).toBeVisible();
      }
    }
    return await context.storageState();
  } finally {
    await context.close();
  }
}

// A failed assertion can restart a worker. Reuse the session actually obtained by
// signing in, so the layout matrix never exercises the sign-in rate limiter.
async function sessionFor(
  browser: Browser,
  baseURL: string | undefined,
  role: Credentials,
  outputDir: string
): Promise<State> {
  const file = resolve(outputDir, `accounts-b.s3.${role}.json`);
  const lock = `${file}.lock`;
  await mkdir(dirname(file), { recursive: true });
  const read = async (): Promise<State | null> => {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return null;
    }
  };
  let state: State | null = null;
  await expect
    .poll(
      async () => {
        state = await read();
        if (state) return true;
        try {
          await mkdir(lock);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          return false;
        }
        try {
          state = await read();
          if (!state) {
            await prepareAccountsFixture();
            state = await signIn(browser, baseURL, role);
            const pending = `${file}.pending`;
            await writeFile(pending, JSON.stringify(state), { mode: 0o600 });
            await rename(pending, file);
          }
          return true;
        } finally {
          await rm(lock, { recursive: true });
        }
      },
      { timeout: 110_000 }
    )
    .toBe(true);
  if (!state) throw new Error('Browser session was not saved.');
  return state;
}

async function visit(page: Page, screen: Screen, role: Credentials) {
  const errors: string[] = [];
  const failed: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('requestfailed', (request) => {
    failed.push(
      `${request.method()} ${new URL(request.url()).pathname} ${request.failure()?.errorText}`
    );
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      failed.push(
        `${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`
      );
    }
  });
  const path = pathFor(screen);
  const query = new URLSearchParams();
  if (
    role === 'owner' &&
    ['journal-evidence-export', 'profit-loss', 'trial-balance-control', 'liquidity-kpi'].includes(
      screen.slug
    )
  ) {
    query.set('branch', PHARMACY_E2E.branchId);
    if (screen.slug === 'liquidity-kpi') query.set('cutoff', '2026-09-30');
    else {
      query.set('from', '2026-09-01');
      query.set('to', '2026-09-30');
    }
  }
  const response = await page.goto(query.size ? `${path}?${query}` : path, { waitUntil: 'load' });
  await expect(page).toHaveURL((url) => url.pathname === path);
  await expect(page.getByRole('main')).toBeVisible();
  await expect(page.locator('h1').first()).toBeVisible();
  if (screen.slug === 'provider-refunds') {
    // The client screen loads branches and then the current branch's refund state.
    await expect(page.getByText(/^(?:Loading your branches|Loading branch refunds)…$/)).toHaveCount(
      0,
      { timeout: 25_000 }
    );
    await expect(
      page
        .getByRole('heading', { name: 'Refunds and review decisions' })
        .or(
          page.getByText(
            /^(?:Choose a branch to|Unable to load your branches|Active branch access is required|Finance read access|Could not load branch refunds)/
          )
        )
        .first()
    ).toBeVisible();
  }
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { status: response?.status(), errors, failed };
}

async function checkNames(page: Page) {
  const controls = page.locator(controlSelector).filter({ visible: true });
  const unnamed: string[] = [];
  for (const control of await controls.all()) {
    if (
      await control.evaluate((element) => Boolean(element.closest('[aria-hidden=true], [inert]')))
    )
      continue;
    try {
      await expect(control).toHaveAccessibleName(/\S/, { timeout: 250 });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('toHaveAccessibleName')) throw error;
      unnamed.push(
        await control.evaluate((element) => {
          const type = element.getAttribute('type');
          const name = element.getAttribute('name');
          return [element.tagName.toLowerCase(), type, name, element.getAttribute('data-slot')]
            .filter(Boolean)
            .join(' ');
        })
      );
    }
  }
  expect(unnamed, 'every exposed button, link and form field has a name').toEqual([]);
}

function focusStyle(locator: Locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      outline: style.outlineStyle === 'none' || style.outlineWidth === '0px' ? '' : style.outline,
      shadow: style.boxShadow,
      border: style.borderColor,
      background: style.backgroundColor,
      decoration: style.textDecorationLine,
    };
  });
}

async function checkKeyboard(page: Page, screen: Screen) {
  const main = page.getByRole('main');
  const skipLink = page.getByRole('link', { name: 'Skip to content' });
  await page.keyboard.press('Tab');
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeInViewport();

  const target = main.getByRole(screen.action.role, { name: screen.action.name, exact: true });
  await expect(target).toHaveCount(1);
  await expect(target).toBeEnabled({ timeout: 1000 });
  const before = await focusStyle(target);
  const limit = (await page.locator(controlSelector).count()) + 2;
  for (let step = 0; step < limit; step++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((element) => element === document.activeElement)) break;
    expect(
      await skipLink.evaluate((element) => element === document.activeElement),
      'Tab wrapped before the primary action'
    ).toBe(false);
  }
  await expect(target).toBeFocused({ timeout: 1000 });
  await expect(target).toBeInViewport();
  expect(await target.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  await expect.poll(() => focusStyle(target)).not.toEqual(before);
  await page.keyboard.press('Tab');
  await expect(target).not.toBeFocused();
}

async function capture(page: Page, screen: Screen, { width }: Viewport, theme: Theme) {
  await page.screenshot({
    path: resolve(checkout, `${screen.slug}-${width}-${theme}.png`),
    fullPage: true,
    animations: 'disabled',
    // Do not inject inline caret styles into inputs that may still be hydrating.
    caret: 'initial',
    // Expand only the app shell's vertical scrolling region, leaving table overflow intact.
    style:
      'nextjs-portal { display: none !important; } .studio-viewport, .studio-shell { height: auto !important; } .studio-canvas { overflow-y: visible !important; }',
  });
}

test.use({ isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
test.describe.configure({ timeout: 120_000 });

type Health = Awaited<ReturnType<typeof visit>>;
type Check = (page: Page, screen: Screen, health: Health) => Promise<void>;
const audits: Record<Audit, Check> = {
  'menu name': async (page, screen) => {
    await expect(page.locator('h1')).toHaveCount(1);
    await expect(page.locator('h1')).toHaveText(screen.title, { timeout: 1000 });
  },
  overflow: async (page) => {
    const overflow = await page.evaluate(() =>
      [document.documentElement, document.body, document.querySelector('main')!].map((element) =>
        Math.max(0, element.scrollWidth - element.clientWidth)
      )
    );
    expect(overflow).toEqual([0, 0, 0]);
  },
  'accessible names': (page) => checkNames(page),
  'internal copy': async (page) => {
    const visibleCopy = await page.evaluate(() => {
      // Audit source text, not Studio's intentional uppercase formatting of table headers.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      const text: string[] = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const parent = node.parentElement;
        if (
          !parent ||
          !node.textContent?.trim() ||
          parent.closest('script, style, [aria-hidden=true], [inert], .sr-only') ||
          ['hidden', 'collapse'].includes(getComputedStyle(parent).visibility)
        )
          continue;
        range.selectNodeContents(node);
        if (range.getClientRects().length) text.push(node.textContent);
      }
      return text.join('\n');
    });
    const shownValues = await page
      .locator('main input:is([type=text], :not([type])):visible')
      .evaluateAll((inputs) =>
        (inputs as HTMLInputElement[])
          .filter((input) => !input.closest('[aria-hidden=true], [inert], .sr-only'))
          .map((input) => input.value)
      );
    const copy = [visibleCopy, ...shownValues].join('\n');
    const matches = internalWords.flatMap((pattern) => copy.match(pattern)?.[0] ?? []);
    expect(matches, 'no visible internal identifiers, enum values or UTC timestamps').toEqual([]);
  },
  'page health': async (page, _screen, health) => {
    expect.soft(health.status).toBe(200);
    expect.soft(health.failed, 'network failures or HTTP error responses').toEqual([]);
    expect.soft(health.errors, 'console or uncaught page errors').toEqual([]);
    await expect(page.getByRole('main').getByText(errorState)).toHaveCount(0);
  },
  keyboard: (page, screen) => checkKeyboard(page, screen),
};
const auditNames = Object.keys(audits) as Audit[];

test.describe('seeded owner', () => {
  let state: State;
  test.beforeAll(async ({ browser, baseURL }, info) => {
    info.setTimeout(120_000);
    state = await sessionFor(browser, baseURL, 'owner', info.project.outputDir);
  });

  for (const screen of screens) {
    for (const size of viewports) {
      for (const theme of themes) {
        test.describe(`${screen.slug} ${size.width} ${theme}`, () => {
          // Independent tests report a known failed assertion without masking a different regression.
          test.describe.configure({ mode: 'default' });
          let page: Page;
          let health: Health;
          test.beforeAll(async ({ browser, baseURL }, info) => {
            info.setTimeout(120_000);
            const context = await browser.newContext({
              baseURL,
              storageState: state,
              viewport: size,
              colorScheme: theme,
              reducedMotion: size.width >= 1024 ? 'reduce' : 'no-preference',
            });
            page = await context.newPage();
            await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
            health = await visit(page, screen, 'owner');
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme, {
              timeout: 20_000,
            });
          });
          test.afterAll(async () => {
            await page?.context().close();
          });

          test('owner screen audit and screenshot', async () => {
            await capture(page, screen, size, theme);
            for (const audit of auditNames) {
              if (!screen.findings?.[audit])
                await test.step(audit, () => audits[audit](page, screen, health));
            }
          });

          for (const audit of auditNames) {
            const finding = screen.findings?.[audit];
            if (!finding) continue;
            test(audit, async () => {
              test.fail(true, finding);
              await audits[audit](page, screen, health);
            });
          }
        });
      }
    }
  }
});

test.describe('seeded cashier', () => {
  let state: State;
  test.beforeAll(async ({ browser, baseURL }, info) => {
    info.setTimeout(120_000);
    state = await sessionFor(browser, baseURL, 'cashier', info.project.outputDir);
  });
  for (const screen of screens) {
    test(`${screen.slug} opens or shows no access`, async ({ browser, baseURL }) => {
      const context = await browser.newContext({ baseURL, storageState: state });
      try {
        const page = await context.newPage();
        const health = await visit(page, screen, 'owner');
        const main = page.getByRole('main');
        const refused = main.getByText(noAccess).first();
        const opened = main.getByRole('heading', { level: 1, name: screen.title, exact: true });
        await expect(main.getByText(errorState)).toHaveCount(0);
        await expect(opened.or(refused).first()).toBeVisible();
        const denied = await refused.isVisible();
        expect(denied ? [200, 403] : [200]).toContain(health.status);
        // The standard refusal may be rendered from a 403 document or a handled refund read.
        const refusedRefund =
          screen.slug === 'provider-refunds' &&
          (await main
            .getByText(
              'Finance read access, card-review permission and counter access at this branch are required.',
              { exact: true }
            )
            .isVisible());
        const refusal = (request: string) =>
          (denied && request === `403 GET ${pathFor(screen)}`) ||
          (refusedRefund && request === '403 GET /api/trpc/pharmacyCardTerminal.providerRefunds');
        const expectedRefusal = health.failed.some(refusal);
        expect(health.failed.filter((failure) => !refusal(failure))).toEqual([]);
        expect(
          health.errors.filter(
            (error) =>
              !(
                expectedRefusal &&
                /^Failed to load resource: the server responded with a status of 403 \(Forbidden\)$/.test(
                  error
                )
              )
          )
        ).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }
});
