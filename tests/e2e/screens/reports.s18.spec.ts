import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import pg from 'pg';
import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { moduleDefinitionForKey } from '../../../src/lib/module-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');
test.skip(({ isMobile }) => Boolean(isMobile), 'The spec sets its own viewport matrix.');
test.describe.configure({ mode: 'default', timeout: 120_000 });

const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const root = '/pharmacy/reports';
const loopback = ['127.0.0.1', 'localhost', '[::1]'];
const reportDenied =
  'You need the operational reports permission to view pharmacy reports. Ask your workspace administrator to grant it.';
const screens = [
  {
    slug: 'reports',
    path: root,
    menu: 'Reports & Insights',
    ready: 'Selected period at a glance',
    action: 'Apply filters',
    denied: reportDenied,
  },
  // The operations URL is an alias of Reports & Insights, not its own menu entry.
  {
    slug: 'operations',
    path: root + '/operations',
    menu: 'Reports & Insights',
    ready: 'Selected period at a glance',
    action: 'Apply filters',
    denied: reportDenied,
  },
  {
    slug: 'replenishment',
    path: root + '/replenishment',
    menu: 'Replenishment',
    ready: 'Report status',
    action: 'Read replenishment report',
    denied:
      'Report access, your session or source data is unavailable. Retry, or ask your workspace administrator to check Pharmacy Reports access.',
  },
  {
    slug: 'repeat-purchasing',
    path: root + '/repeat-purchasing',
    menu: 'Repeat purchasing',
    ready: 'Identity coverage',
    action: 'Apply cohort window',
    denied:
      'Owner financial-report access, an enabled pharmacy reports module and an authorized active branch are required. Contact your workspace administrator.',
  },
  {
    slug: 'supplier-credit-follow-up',
    path: root + '/supplier-credit-follow-up',
    menu: 'Supplier-credit follow-up',
    ready: 'Prepare follow-up',
    action: 'Prepare draft',
    denied:
      'An active session, financial and operational report permissions, and Pharmacy reports and procurement access are required. Ask your workspace administrator to review access.',
  },
  {
    slug: 'branch-comparison',
    path: root + '/branch-comparison',
    menu: 'Compare branches',
    ready: 'Branch performance',
    action: 'Apply dates',
    denied: 'Owner access and financial-report permission are required.',
  },
] as const;
type Screen = (typeof screens)[number];
let ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>>;

test.beforeAll(async ({ baseURL, browser }) => {
  test.setTimeout(120_000);
  const ownerEmail = process.env.PHARMACY_E2E_ADMIN_EMAIL;
  if (
    process.env.STAGING_DEMO_SEED === '1' ||
    !ownerEmail ||
    !/@[^@]+\.(?:test|invalid)$/.test(ownerEmail) ||
    !baseURL ||
    !loopback.includes(new URL(baseURL).hostname)
  ) {
    throw new Error('S18 requires a loopback app and a synthetic pharmacy seed email.');
  }
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  if (!loopback.includes(new URL(connectionString).hostname)) {
    throw new Error('S18 requires disposable loopback PostgreSQL.');
  }
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    const role = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await db.query('BEGIN');
    await db.query("SELECT set_config('app.is_platform_admin', 'true', true)");
    // The counter seed gives this synthetic admin the Reports capabilities but not
    // the system Owner role or the Reports module needed for these screens.
    const owner = await db.query(
      `UPDATE organization_roles r SET key = 'owner', name = 'Owner', "updatedAt" = now()
       FROM users u WHERE r.id = $1 AND r."organizationId" = $2 AND r."isSystem"
       AND r.key IN ('administrator', 'owner') AND u.id = $3 AND u.email = $4
       AND u."organizationId" = r."organizationId" AND u."organizationRoleId" = r.id
       AND u.role = 'ADMIN'`,
      [PHARMACY_E2E.roleId, PHARMACY_E2E.organizationId, PHARMACY_E2E.adminId, ownerEmail]
    );
    expect(owner.rowCount, 'Run the pharmacy counter seed first').toBe(1);
    const reportModule = moduleDefinitionForKey('pharmacy-reports')!;
    await db.query(
      `INSERT INTO platform_modules (id, key, name, category, "routePrefix", band, vertical, "updatedAt")
       VALUES ('module_s18_reports', $1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (key) DO NOTHING`,
      [
        reportModule.key,
        reportModule.name,
        reportModule.category,
        reportModule.routePrefix,
        reportModule.band,
        reportModule.vertical,
      ]
    );
    const license = await db.query(
      `INSERT INTO platform_package_modules (id, "packageId", "moduleId", enabled)
       SELECT 'package_module_s18_reports', $1, id, true FROM platform_modules WHERE key = $2
       ON CONFLICT ("packageId", "moduleId") DO UPDATE SET enabled = true`,
      [PHARMACY_E2E.packageId, reportModule.key]
    );
    expect(license.rowCount).toBe(1);
    await db.query('COMMIT');
  } finally {
    await db.end();
  }

  const page = await browser.newPage({ baseURL });
  try {
    await signIn(page, ownerEmail);
    ownerCookies = await page.context().cookies();
  } finally {
    await page.close();
  }
});

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required.');
  await page.goto('/login');
  const passwordField = page.getByLabel('Password', { exact: true });
  // Confirm the form has hydrated before submitting it.
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const landing = /\/(dashboard|pharmacy)(?:\/|$|\?)/;
  await expect
    .poll(async () => landing.test(page.url()) || (await workspace.isVisible()), {
      timeout: 30_000,
    })
    .toBe(true);
  if (await workspace.isVisible()) await workspace.click();
  await expect(page).toHaveURL(landing);
}

function observeErrors(page: Page) {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
  page.on('requestfailed', (request) =>
    errors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`)
  );
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

async function openReport(page: Page, screen: Screen) {
  const response = await page.goto(screen.path);
  expect(response?.ok()).toBe(true);
  expect(new URL(page.url()).pathname).toBe(screen.path);
  await expect(page.getByRole('main').locator('h1')).toBeVisible();
}

function mainAction(page: Page, screen: Screen) {
  return page.getByRole('main').getByRole('button', { name: screen.action, exact: true });
}

async function checkNames(page: Page) {
  const controls = page
    .locator(
      'button, summary, a[href], input:not([type=hidden]), select, textarea, [contenteditable=true], ' +
        '[role=button], [role=link], [role=checkbox], [role=combobox], [role=listbox], ' +
        '[role=radio], [role=searchbox], [role=slider], [role=spinbutton], [role=switch], [role=textbox]'
    )
    .filter({ visible: true });
  for (const control of await controls.all()) {
    // The SelectField native bridge is not exposed as a second interactive control.
    if (await control.evaluate((node) => Boolean(node.closest('[aria-hidden=true], [inert]'))))
      continue;
    const description = await control.evaluate(
      (node) => node.getAttribute('name') || node.id || node.outerHTML.slice(0, 160)
    );
    await expect
      .soft(control, `Accessible name for ${description}`)
      .toHaveAccessibleName(/\S/, { timeout: 700 });
  }
}

async function checkKeyboard(page: Page, action: Locator) {
  await expect(action).toBeEnabled();
  const paint = () =>
    action.evaluate((node) => {
      const { outlineStyle, outlineWidth, outlineColor, boxShadow } = getComputedStyle(node);
      return { outlineStyle, outlineWidth, outlineColor, boxShadow };
    });
  const before = await paint();
  const visited = await page.evaluateHandle(() => ({
    seen: new Set<Element>(),
    previous: null as Element | null,
  }));
  try {
    for (let i = 0; i < 180; i++) {
      await page.keyboard.press('Tab');
      if (await action.evaluate((node) => node === document.activeElement)) break;
      if (
        await visited.evaluate((state) => {
          const active = document.activeElement;
          // A native date field may contain several consecutive stops.
          if (!active || active === state.previous) return false;
          state.previous = active;
          if (state.seen.has(active)) return true;
          state.seen.add(active);
          return false;
        })
      )
        break;
    }
    await expect(action, 'Tab reaches the main action without cycling').toBeFocused();
    await expect(action).toBeInViewport();
    expect(await action.evaluate((node) => node.matches(':focus-visible'))).toBe(true);
    await expect
      .poll(
        async () => {
          const after = await paint();
          const outline =
            !['none', 'hidden'].includes(after.outlineStyle) &&
            parseFloat(after.outlineWidth) > 0 &&
            !['transparent', 'rgba(0, 0, 0, 0)'].includes(after.outlineColor);
          return (
            (outline && JSON.stringify(after) !== JSON.stringify(before)) ||
            (after.boxShadow !== 'none' && after.boxShadow !== before.boxShadow)
          );
        },
        { message: 'Keyboard focus adds a visible outline or ring' }
      )
      .toBe(true);
  } finally {
    await visited.dispose();
  }
}

const internalText = {
  'permission key': /\b[a-z][a-z0-9-]*:(?:[a-z][a-z0-9-]*|\*)(?=$|[\s.,;:?!)}\]])/i,
  'raw ID':
    /\b(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|c[a-z0-9]{24}|(?:org|branch|user|role|module|txn|journal|acct|lot|supplier|sale|report|medicine|product|inventory|seed|loc|stock|batch|pba)_[a-z0-9_]+)\b/i,
  'missing value': /\b(?:undefined|null|NaN)\b/,
  'raw enum':
    /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|ADMIN|EMPLOYEE|ACTIVE|INACTIVE|COMPLETED|PENDING|DRAFT|APPLIED|OPEN|CLOSED|CRITICAL|WARNING|EXPIRED|AVAILABLE|UNAVAILABLE|CASH|CARD|BANK|CREDIT|DEBIT)\b/,
  'UTC time':
    /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]00:?00)|\d{1,2}:\d{2}(?::\d{2})?\s*(?:UTC|GMT|Z))\b/,
};

async function visibleCopy(page: Page) {
  return page.locator('body').evaluate((body) => {
    function isPainted(node: Element) {
      const closed = node.closest('details:not([open])');
      if (closed && !closed.querySelector(':scope > summary')?.contains(node)) return false;
      return node.checkVisibility({
        contentVisibilityAuto: true,
        opacityProperty: true,
        visibilityProperty: true,
      });
    }
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const text: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !node.textContent?.trim() ||
        !parent ||
        parent.closest('script,style,template,noscript,option,.sr-only,nextjs-portal') ||
        !isPainted(parent)
      )
        continue;
      range.selectNodeContents(node);
      if (range.getClientRects().length) text.push(node.textContent.trim());
    }
    // Check displayed selections and values too, not the underlying submitted option IDs.
    for (const field of body.querySelectorAll('select, input:not([type=hidden]), textarea')) {
      if (!isPainted(field) || field.closest('[aria-hidden=true],.sr-only')) continue;
      if (field instanceof HTMLSelectElement)
        text.push(...Array.from(field.selectedOptions, (option) => option.label));
      else if (
        field instanceof HTMLTextAreaElement ||
        (field instanceof HTMLInputElement && field.type !== 'password')
      )
        text.push(field.value || field.placeholder);
    }
    return text.join('\n');
  });
}

for (const screen of screens) {
  for (const width of widths) {
    for (const theme of themes) {
      test(`owner reads ${screen.slug} at ${width}px in ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({
          colorScheme: theme,
          reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
        });
        await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
        await page.context().addCookies(ownerCookies);
        const errors = observeErrors(page);
        await openReport(page, screen);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.locator('h1')).toHaveCount(1);
        const action = mainAction(page, screen);
        await expect(action).toBeVisible();
        await expect(page.getByRole('heading', { name: screen.ready, exact: true })).toBeVisible();
        await expect(page.getByText(screen.denied, { exact: true })).toHaveCount(0);
        await page.screenshot({
          path: resolve('qa/pack4/s18', `${screen.slug}-${width}-${theme}.png`),
          fullPage: true,
          caret: 'initial',
          animations: 'disabled',
          // The Studio canvas owns vertical scroll, so expand it for capture only.
          style:
            '.studio-viewport, .studio-shell { height: auto !important; } .studio-canvas { overflow: visible !important; } nextjs-portal { display: none !important; }',
        });
        const overflow = await page.evaluate(() =>
          [document.documentElement, document.body, document.querySelector('main')!].map(
            (node) => node.scrollWidth - node.clientWidth
          )
        );
        expect
          .soft(overflow, 'Document, body and main must not scroll sideways')
          .toEqual([0, 0, 0]);
        await checkNames(page);
        const copy = await visibleCopy(page);
        if (screen.slug === 'replenishment') {
          // Enable the main action via the ordinary medicine picker without submitting the report.
          const medicine = page.getByRole('combobox', { name: 'Find medicine' });
          const name = PHARMACY_E2E.medicines.otc.name;
          const option = page.getByRole('option', { name, exact: true });
          await medicine.fill(name);
          await expect(option).toBeVisible();
          await medicine.press('Escape');
          await expect(option).toHaveCount(0);
          await medicine.press('ArrowDown');
          await expect(option).toBeVisible();
          await medicine.press('Enter');
          await expect(medicine).toHaveValue(name);
        }
        await checkKeyboard(page, action);
        expect(errors, 'No console errors, exceptions, or failed requests').toEqual([]);
        const heading = page.locator('h1');
        const headingText = await heading.innerText();
        const overview = screen.slug === 'reports' || screen.slug === 'operations';
        const scans = Object.entries(internalText).map(([kind, pattern]) => ({
          kind,
          hits: copy.split('\n').filter((line) => pattern.test(line)),
        }));
        const coverageTimes: string[] = [];
        if (screen.slug === 'supplier-credit-follow-up') {
          const title = page.getByRole('heading', { name: 'Source coverage', exact: true });
          await expect(title).toBeVisible();
          const coverage = page.locator('[data-slot="section-card"]').filter({ has: title });
          const rows = await coverage.getByText(/Observed:/).allTextContents();
          for (const row of rows) {
            const match = /Observed:\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\.$/.exec(
              row.trim()
            );
            if (match) coverageTimes.push(match[1]!);
          }
        }
        for (const { kind, hits } of scans) {
          const newLeaks = hits.filter((line) => {
            if (kind === 'UTC time') {
              const index = coverageTimes.indexOf(line);
              if (index !== -1) {
                coverageTimes.splice(index, 1);
                return false;
              }
            }
            return !(
              overview &&
              ((kind === 'missing value' &&
                /^\. Estimates sum recorded non-null values; missing estimates are excluded, coverage is unknown\. They are neither sales nor realized losses\. Excludes$/.test(
                  line
                )) ||
                (kind === 'raw enum' &&
                  /^On-hand units in AVAILABLE disposition and ACTIVE batches, expiring after read time and before (30|60|90|180) days, multiplied by frozen unit cost\.$/.test(
                    line
                  )))
            );
          });
          expect(newLeaks, `Additional visible ${kind}`).toEqual([]);
        }
        if (!test.info().errors.length) {
          if (overview && [screen.menu, 'Reports'].includes(headingText)) {
            // The overview heading differs from the menu, and its definitions expose non-null, AVAILABLE and ACTIVE.
            test.fail();
          } else if (
            screen.slug === 'branch-comparison' &&
            [screen.menu, 'Branch comparison'].includes(headingText)
          ) {
            // The Branch comparison heading differs from its Compare branches menu link.
            test.fail();
          } else if (screen.slug === 'supplier-credit-follow-up' && headingText === screen.menu) {
            // The Source coverage cards display raw UTC observation times.
            test.fail();
          }
        }
        for (const { kind, hits } of scans)
          expect.soft(hits, `Visible text must not expose a ${kind}`).toEqual([]);
        await expect(heading).toHaveText(screen.menu, { timeout: 700 });
      });
    }
  }
}

test('seeded cashier sees each report or its access refusal, never an error', async ({
  context,
  page,
}) => {
  await signIn(page, PHARMACY_E2E.cashierEmail);
  await page.close();
  for (const screen of screens) {
    await test.step(screen.slug, async () => {
      const report = await context.newPage();
      try {
        const errors = observeErrors(report);
        await openReport(report, screen);
        const denied = report.getByText(screen.denied, { exact: true });
        if (await denied.isVisible()) await expect(denied).toBeVisible();
        else {
          await expect(mainAction(report, screen)).toBeVisible();
          await expect(
            report.getByRole('heading', { name: screen.ready, exact: true })
          ).toBeVisible();
        }
        await expect(
          report.getByRole('heading', { name: /something went wrong|application error|not found/i })
        ).toHaveCount(0);
        expect(errors, 'No console errors, exceptions, or failed requests').toEqual([]);
      } finally {
        await report.close();
      }
    });
  }
});
