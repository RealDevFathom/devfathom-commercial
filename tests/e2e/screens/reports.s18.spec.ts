import { resolve } from 'node:path';
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { screenOwner } from './screen-owner';
import { observeReportDelivery } from './report-delivery';
import { watchRequestFailures } from './route-prefetch';

const fixture = screenOwner('s18', [
  'reports:operational',
  'reports:financial',
  'pharmacy:procurement',
]);
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');
test.skip(({ isMobile }) => Boolean(isMobile), 'The spec sets its own viewport matrix.');
test.describe.configure({ mode: 'default', timeout: 120_000 });

const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;
const root = '/pharmacy/reports';
const reportDenied = 'You do not have access to Reports. To get it, ask the owner.';
const screens = [
  {
    slug: 'reports',
    path: root,
    heading: 'Reports',
    ready: 'Sales by day · figures',
    action: 'Compare with previous period',
    denied: reportDenied,
  },
  // Financial readers reach the operational filters through the visual report header.
  {
    slug: 'operations',
    path: root + '/operations',
    heading: 'Reports',
    ready: 'Selected period at a glance',
    action: 'Apply filters',
    denied: reportDenied,
  },
  {
    slug: 'replenishment',
    path: root + '/replenishment',
    heading: 'Replenishment',
    ready: 'Report status',
    action: 'Read replenishment report',
    denied:
      'Report access, your session or source data is unavailable. Retry, or ask your workspace administrator to check Pharmacy Reports access.',
  },
  {
    slug: 'repeat-purchasing',
    path: root + '/repeat-purchasing',
    heading: 'Repeat purchasing',
    ready: 'Identity coverage',
    action: 'Apply cohort window',
    denied:
      'Owner financial-report access, an enabled pharmacy reports module and an authorized active branch are required. Contact your workspace administrator.',
  },
  {
    slug: 'supplier-credit-follow-up',
    path: root + '/supplier-credit-follow-up',
    heading: 'Supplier-credit follow-up',
    ready: 'Prepare follow-up',
    action: 'Prepare draft',
    denied:
      'An active session, financial and operational report permissions, and Pharmacy reports and procurement access are required. Ask your workspace administrator to review access.',
  },
  {
    slug: 'branch-comparison',
    path: root + '/branch-comparison',
    heading: 'Branch comparison',
    ready: 'Branch performance',
    action: 'Apply dates',
    denied: 'Owner access and financial-report permission are required.',
  },
] as const;
type Screen = (typeof screens)[number];
let ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>>;

test.afterAll(() => fixture.teardown());
test.beforeAll(async ({ baseURL, browser }) => {
  await fixture.setup(baseURL);
  const page = await browser.newPage({ baseURL });
  try {
    await signIn(page, fixture.email);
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

function observeErrors(page: Page, failures?: Request[]) {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
  watchRequestFailures(page, (request) => {
    if (failures) {
      failures.push(request);
      return;
    }
    errors.push(
      `${request.method()} ${request.url()} ${request.failure()?.errorText} (${request.resourceType()}, rsc=${request.headers().rsc}, prefetch=${request.headers()['next-router-prefetch']})`
    );
  });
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
  return page.getByRole('main').getByRole(screen.slug === 'reports' ? 'switch' : 'button', {
    name: screen.action,
    exact: true,
  });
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

async function expectVisualSales(page: Page) {
  const main = page.getByRole('main');
  await expect(
    main.getByRole('navigation', { name: 'Visual reports' }).getByRole('button', {
      name: 'Sales',
      exact: true,
      pressed: true,
    })
  ).toBeVisible();
  await expect(main.getByRole('heading', { name: screens[0].ready, exact: true })).toBeVisible();
  await expect(main.getByText(/^Previous period · /)).toBeVisible();
  await expect(main.locator('[data-report-print] [aria-busy="true"]')).toHaveCount(0);
  await expect(main.locator('[data-report-print]').getByRole('alert')).toHaveCount(0);
}

test('owner uses the keyboard to compare this month with the preceding equal-length period', async ({
  page,
}) => {
  await page.context().addCookies(ownerCookies);
  const errors = observeErrors(page);
  await openReport(page, screens[0]);
  await expectVisualSales(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('combobox', { name: 'Period', exact: true })).toContainText(
    'This month'
  );
  // Use the branch's displayed business dates, which can differ from the browser clock.
  const caption = await main.getByText(/^Completed sales after discounts · /).innerText();
  const range = caption.match(/· (\d{4}-\d{2}-01)(?: to (\d{4}-\d{2}-\d{2}))?\.$/);
  if (!range) throw new Error('Missing month-to-date sales period: ' + caption);
  const monthlyLink = main.getByRole('link', { name: 'Operational reports', exact: true });
  const monthlyTarget = new URL(
    await monthlyLink.evaluate((node) => (node as HTMLAnchorElement).href)
  );
  expect(monthlyTarget.pathname).toBe(root + '/operations');
  expect(monthlyTarget.searchParams.get('from')).toBe(range[1]);
  expect(monthlyTarget.searchParams.get('to')).toBe(range[2] ?? range[1]);
  const start = Date.parse(range[1]);
  const end = Date.parse(range[2] ?? range[1]);
  const day = 86_400_000;
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const priorEnd = start - day;
  const priorStart = priorEnd - (end - start);
  const expected = date(priorStart) + (priorStart === priorEnd ? '' : ' to ' + date(priorEnd));
  const comparison = main.getByText(/^Previous period · /);
  await expect(comparison).toHaveText('Previous period · ' + expected);
  const toggle = mainAction(page, screens[0]);
  await checkKeyboard(page, toggle);
  await expect(toggle).toBeChecked();
  await page.keyboard.press('Space');
  await expect(toggle).not.toBeChecked();
  await expect(comparison).toHaveCount(0);
  await page.keyboard.press('Space');
  await expect(toggle).toBeChecked();
  await expect(comparison).toHaveText('Previous period · ' + expected);
  expect(errors).toEqual([]);
});

test('owner identifies Reports & Insights and opens Compare branches for the selected period', async ({
  page,
}) => {
  await page.context().addCookies(ownerCookies);
  const failures: Request[] = [];
  const errors = observeErrors(page, failures);
  const initial = { branch: PHARMACY_E2E.branchId, from: '2026-09-01', to: '2026-09-03' };
  await page.goto(root + '?' + new URLSearchParams(initial));
  await expectVisualSales(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Reports', exact: true })).toBeVisible();
  const navigation = page.getByRole('navigation', { name: 'Primary navigation' });
  const group = navigation.getByRole('button', { name: 'Reports', exact: true });
  if (await group.isVisible()) await group.press('Enter');
  const reports = navigation.getByRole('link', { name: 'Reports & Insights', exact: true });
  await expect(reports).toHaveAttribute('href', root);
  await expect(reports).toHaveAttribute('aria-current', 'page');
  if (await group.isVisible()) await reports.press('Escape');
  const operations = main.getByRole('link', { name: 'Operational reports', exact: true });
  const branch = main.getByRole('combobox', { name: 'Branch', exact: true });
  await expect(branch).toContainText(PHARMACY_E2E.branchName);
  await expect(operations).toHaveAttribute(
    'href',
    root + '/operations?' + new URLSearchParams(initial)
  );

  // Clear the initial branch and edit the dates without reloading the visual report.
  await branch.press('Enter');
  await page.getByRole('option', { name: 'All available branches', exact: true }).click();
  await expectVisualSales(page);
  const dates = { from: '2026-09-02', to: initial.to };
  const period = new URLSearchParams(dates);
  await main.getByLabel('From', { exact: true }).fill(dates.from);
  await expect(operations).toHaveAttribute('href', root + '/operations?' + period);
  await expectVisualSales(page);
  await branch.press('Enter');
  await page.getByRole('option', { name: PHARMACY_E2E.branchName, exact: true }).click();
  await expectVisualSales(page);
  const operationsTarget =
    root + '/operations?' + new URLSearchParams({ branch: initial.branch, ...dates });
  await expect(operations).toHaveAttribute('href', operationsTarget);
  await operations.focus();
  await page.waitForLoadState('networkidle', { timeout: 15_000 });
  const target = root + '/branch-comparison?' + period;
  const incomplete = await observeReportDelivery(page, [operationsTarget, target]);
  await operations.press('Enter');
  await expect(page).toHaveURL(operationsTarget);
  await expect(main.getByRole('heading', { name: screens[1].ready, exact: true })).toBeVisible();
  await expect(main.locator('[data-report-filters] select[name="branch"]')).toHaveValue(
    initial.branch
  );
  const dateField = (name: string) => main.locator(`input[type="date"][name="${name}"]`);
  await expect(dateField('from')).toHaveValue(dates.from);
  await expect(dateField('to')).toHaveValue(dates.to);
  const compare = main.getByRole('link', { name: 'Compare branches', exact: true });
  await expect(compare).toHaveAttribute('href', target);
  // Finish the initial streamed report before navigating away. A required
  // request cancelled during navigation should still fail this check.
  await compare.focus();
  await page.waitForLoadState('networkidle', { timeout: 15_000 });
  await compare.press('Enter');
  await expect(page).toHaveURL(target);
  await expect(dateField('from')).toHaveValue(dates.from);
  await expect(dateField('to')).toHaveValue(dates.to);
  await expect(
    main.getByRole('heading', { level: 1, name: 'Branch comparison', exact: true })
  ).toBeVisible();
  await expect(
    main.getByRole('heading', { name: 'Branch performance', exact: true })
  ).toBeVisible();
  await page.waitForLoadState('networkidle', { timeout: 15_000 });
  await expect.poll(() => incomplete(failures)).toEqual([]);
  expect(errors).toEqual([]);
});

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
        if (screen.slug === 'reports') await expectVisualSales(page);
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
        await expect(heading).toHaveText(screen.heading);
        const scans = Object.entries(internalText).map(([kind, pattern]) => ({
          kind,
          hits: copy.split('\n').filter((line) => pattern.test(line)),
        }));
        for (const { kind, hits } of scans)
          expect.soft(hits, `Visible text must not expose a ${kind}`).toEqual([]);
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
        if (screen.slug === 'reports') {
          // The seeded cashier has no reports grant.
          await expect(denied).toBeVisible();
          await expect(report.getByRole('navigation', { name: 'Visual reports' })).toHaveCount(0);
        } else if (await denied.isVisible()) await expect(denied).toBeVisible();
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
