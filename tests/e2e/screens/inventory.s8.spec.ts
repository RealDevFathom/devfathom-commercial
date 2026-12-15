import { resolve } from 'node:path';

import {
  expect,
  test as base,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { screenOwner } from './screen-owner';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
type Theme = 'light' | 'dark';

const inventory = '/pharmacy/inventory';
const screenshotDirectory = resolve('qa/pack4/s8');

const fixture = screenOwner('s8', 'template');
const test = base.extend<
  Record<never, never>,
  { ownerSession: StorageState; cashierSession: StorageState; inventoryOrigin: string }
>({
  inventoryOrigin: [
    async ({}, use, info) => {
      const origin = new URL(info.project.use.baseURL ?? 'http://127.0.0.1:4319');
      expect(['localhost', '127.0.0.1', '[::1]']).toContain(origin.hostname);
      await use(origin.origin);
    },
    { scope: 'worker' },
  ],
  ownerSession: [
    async ({ browser, inventoryOrigin }, provide) => {
      await fixture.setup(inventoryOrigin, async (db) => {
        // The counter seed has stock but no pending alert. Seed a single, retained
        // review item for the keyboard check. Never confirm or dismiss it.
        const drug = PHARMACY_E2E.medicines.otc;
        await db.query(
          `INSERT INTO pharmacy_drap_ingests
           (id,"organizationId","sourceReference",adapter,kind,"payloadHash","recallPayload",
            "matchStatus","matchDetails","reviewStatus","ingestedById")
           VALUES ('ingest_pharmacy_s8',$1,'S8 review fixture','MANUAL','RECALL','s8-review',$2::jsonb,
                   'MATCHED',$3::jsonb,'PENDING_REVIEW',$4)
           ON CONFLICT (id) DO NOTHING`,
          [
            PHARMACY_E2E.organizationId,
            JSON.stringify({
              productName: drug.name,
              drapRegistrationNumber: 'DRAP-' + drug.batchNumber,
              batchNumbers: [drug.batchNumber],
              reason: 'Synthetic review fixture',
            }),
            JSON.stringify({
              medicineId: drug.id,
              batchesNamed: true,
              batchIds: [drug.batchId],
              batches: [{ id: drug.batchId, batchNumber: drug.batchNumber }],
            }),
            PHARMACY_E2E.adminId,
          ]
        );
      });
      try {
        await provide(
          await actorSession(browser, inventoryOrigin, fixture.email, 'Owner command centre')
        );
      } finally {
        await fixture.teardown();
      }
    },
    { scope: 'worker', timeout: 150_000 },
  ],
  cashierSession: [
    async ({ browser, inventoryOrigin }, provide) => {
      await provide(
        await actorSession(browser, inventoryOrigin, PHARMACY_E2E.cashierEmail, 'Your work today')
      );
    },
    { scope: 'worker', timeout: 150_000 },
  ],
});

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the isolated synthetic pharmacy E2E seed.');
test.beforeEach(({}, info) => {
  test.skip(
    info.project.name === 'mobile-chromium',
    'This spec controls its four viewport sizes directly.'
  );
});
test.describe.configure({ mode: 'default', timeout: 120_000 });
test.use({ video: 'off' });

const viewports = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
] as const;

// Stock has one Inventory menu item. Its child screens use their local
// destination titles, since they do not have independent global menu entries.
const screens = [
  {
    name: 'inventory',
    suffix: '',
    title: 'Inventory',
    ready: 'Lots by earliest expiry',
    noAccess: 'Permission required',
    action: { role: 'link', name: 'Import opening stock' },
  },
  {
    name: 'drap-recalls',
    suffix: '/drap-recalls',
    title: 'DRAP recall alerts',
    ready: 'Alerts waiting for review',
    noAccess: 'Permission required',
    action: { role: 'button', name: 'Review recall and quarantine' },
    clientRead: 'pharmacyInventory.drapRecallQueue',
  },
  {
    name: 'expiry',
    suffix: '/expiry',
    title: 'Expiry board',
    ready: 'Board filters',
    noAccess: 'Permission required',
    action: { role: 'link', name: 'Printable / shareable list' },
  },
  {
    name: 'import',
    suffix: '/import',
    title: 'Import opening stock',
    ready: '1. Upload the opening count',
    empty: { title: 'Set up a branch and stock location first', action: 'Pharmacy setup' },
    noAccess: 'Permission required',
    action: { label: 'CSV or XLSX file' },
    clientRead: 'pharmacyOwnerImport.options',
  },
  {
    name: 'imports',
    suffix: '/imports',
    title: 'Imported stock',
    ready: 'Import references and reconciliation',
    noAccess: 'Inventory access required',
    action: { role: 'button', name: 'Search imports' },
  },
  {
    name: 'labels',
    suffix: '/labels',
    title: 'Print labels',
    ready: 'Choose what to label',
    noAccess: 'Permission required',
    action: { role: 'button', name: 'Search' },
  },
  {
    name: 'transfers',
    suffix: '/transfers',
    title: 'Stock transfers',
    ready: 'Send stock',
    noAccess: 'Permission required',
    action: { role: 'button', name: 'Open branch' },
  },
] as const;
type Screen = (typeof screens)[number];

async function actorSession(browser: Browser, baseURL: string, email: string, landing: string) {
  const page = await browser.newPage({ baseURL });
  try {
    return await signIn(page, email, landing);
  } finally {
    await page.close();
  }
}

async function signIn(page: Page, email: string, landing: string): Promise<StorageState> {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('Set PHARMACY_E2E_ADMIN_PASSWORD to the shared seed password.');

  await page.goto('/login');
  // The reveal button proves the credentials form is hydrated before submitting.
  const passwordField = page.locator('input[name="password"]');
  await expect(async () => {
    if ((await passwordField.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(passwordField).toHaveAttribute('type', 'text', { timeout: 750 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel('Email').fill(email);
  await passwordField.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const heading = page.getByRole('heading', { name: landing, level: 1, exact: true });
  await expect(chooser.or(heading)).toBeVisible({ timeout: 100_000 });
  if (await chooser.isVisible()) await chooser.click();
  await expect(heading).toBeVisible({ timeout: 45_000 });
  return page.context().storageState();
}

function observePage(page: Page) {
  const consoleErrors: { text: string; url: string }[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  const failedResponses: { url: string; status: number }[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error')
      consoleErrors.push({ text: message.text(), url: message.location().url });
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('requestfailed', (request) => {
    failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      failedResponses.push({ url: response.url(), status: response.status() });
    }
  });
  return { consoleErrors, pageErrors, failedRequests, failedResponses };
}

async function openScreen(page: Page, screen: Screen) {
  const response = await page.goto(inventory + screen.suffix);
  expect(response?.status(), 'Inventory document response').toBe(200);
  expect(new URL(page.url()).pathname).toBe(inventory + screen.suffix);
  const main = page.getByRole('main');
  const expected = main.getByRole('heading', { name: screen.ready, exact: true });
  const ready =
    'empty' in screen
      ? expected.or(main.getByRole('heading', { name: screen.empty.title, exact: true }))
      : expected;
  const noAccess = main.getByRole('heading', { name: screen.noAccess, exact: true });
  await expect(ready.or(noAccess)).toBeVisible({ timeout: 45_000 });
  if (screen.name === 'inventory' && (await ready.isVisible())) {
    // Measure the actual Studio trigger rather than the server-rendered native bridge.
    const physicalCount = main.locator('form').filter({
      has: page.locator('input[name="action"][value="create-count"]'),
    });
    await expect(physicalCount.locator('[data-slot="select-trigger"]')).toBeVisible({
      timeout: 30_000,
    });
  }
  await page.waitForLoadState('networkidle', { timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { main, ready, noAccess };
}

async function checkAccessibleNames(page: Page) {
  // Role queries use the browser accessibility-name algorithm. Native file,
  // password and date-style fields have no portable implicit ARIA role.
  const roles = [
    'button',
    'link',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'combobox',
    'listbox',
    'spinbutton',
    'slider',
    'switch',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
  ] as const;
  const unnamed = await Promise.all(
    roles.map(async (role) =>
      page
        .getByRole(role, { name: /^\s*$/ })
        .evaluateAll((nodes) =>
          nodes.filter((node) => node.checkVisibility()).map((node) => node.outerHTML.slice(0, 240))
        )
    )
  );
  const nativeFields = page.locator(
    ':is(input[type="file"], input[type="password"], input[type="date"], input[type="datetime-local"], ' +
      'input[type="time"], input[type="month"], input[type="week"], input[type="color"], [contenteditable="true"]):visible' +
      ':not([aria-hidden="true"], [aria-hidden="true"] *, [inert], [inert] *)'
  );
  expect(unnamed.flat(), 'Visible controls without accessible names').toEqual([]);
  for (const field of await nativeFields.all()) await expect(field).toHaveAccessibleName(/\S/);
}

async function visibleCopy(page: Page) {
  return page.evaluate(() => {
    // Read DOM copy before CSS uppercasing (e.g. table headers) so that a
    // styled human label is not confused with a raw enum. Ignore hidden
    // select bridges, closed native options, and screen-reader-only text.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const text: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !node.textContent?.trim() ||
        !parent ||
        parent.closest('script, style, option, .sr-only, [hidden], nextjs-portal') ||
        getComputedStyle(parent).visibility !== 'visible'
      )
        continue;
      range.selectNodeContents(node);
      if ([...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0)) {
        text.push(node.textContent.trim());
      }
    }
    return text.join('\n');
  });
}

const internalText = [
  /\b(?:undefined|null|NaN)\b/g,
  /\b(?:pharmacy|sop|reports|inventory|stock|users|organization|hr):[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)*\b/g,
  /\b(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|c[a-z0-9]{24}|[0-9A-HJKMNP-TV-Z]{26}|[a-z_]+_pharmacy_counter_e2e(?:_[a-z0-9_]+)?)\b/gi,
  /(?<![\w-])(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|STORE|QUARANTINE|AVAILABLE|HOLD|EXPIRED|RECALLED|RELEASED|ACTIVE|INACTIVE|DRAFT|PENDING|ALLOCATED|APPROVED|DISPATCHED|RECEIVED|CANCELLED|CONFIRMED|DISMISSED|INBOUND|OUTBOUND|POSTED|COMMITTED|REJECTED|UNKNOWN)(?![\w-])/g,
  /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|\+00:00)|\d{1,2}:\d{2}(?::\d{2})?\s*(?:[AP]M\s*)?(?:UTC|GMT)\b|(?:UTC|GMT)\s*\d{1,2}:\d{2})/gi,
];

async function checkKeyboard(page: Page, action: Locator) {
  await expect(action, 'Main action is present before keyboard navigation').toBeVisible({
    timeout: 1500,
  });
  await expect(action).toBeEnabled();
  const restingStyle = await action.evaluate(focusStyle);
  // Bound by the document's interactive elements, including shell navigation
  // and focusable scroll regions. Do not focus the action programmatically.
  const maxTabs = await page
    .locator('a[href], button, input, select, textarea, [tabindex], [contenteditable]')
    .count();
  for (let tabs = 0; tabs < maxTabs + 2; tabs++) {
    await page.keyboard.press('Tab');
    if (await action.evaluate((element) => element === document.activeElement)) break;
  }
  await expect(action, 'Tab must reach the main action without a trap').toBeFocused();
  const focusedStyle = await action.evaluate(focusStyle);
  expect(focusedStyle.focusVisible, 'Keyboard focus must be visibly indicated').toBe(true);
  expect(
    {
      outline: focusedStyle.outline,
      shadow: focusedStyle.shadow,
      background: focusedStyle.background,
      border: focusedStyle.border,
      decoration: focusedStyle.decoration,
      color: focusedStyle.color,
    },
    'The focused action or its focus-within wrapper must look different'
  ).not.toEqual({
    outline: restingStyle.outline,
    shadow: restingStyle.shadow,
    background: restingStyle.background,
    border: restingStyle.border,
    decoration: restingStyle.decoration,
    color: restingStyle.color,
  });
  await page.keyboard.press('Tab');
  await expect(action, 'Tab can also leave the main action').not.toBeFocused();
}

function focusStyle(element: Element) {
  const nodes = [element, element.parentElement, element.parentElement?.parentElement];
  const styles = nodes.flatMap((node) => (node ? [getComputedStyle(node)] : []));
  return {
    focusVisible: element.matches(':focus-visible'),
    outline: styles.map((style) => style.outline),
    shadow: styles.map((style) => style.boxShadow),
    background: styles.map((style) => style.backgroundColor),
    border: styles.map((style) => style.borderColor),
    decoration: styles.map((style) => style.textDecoration),
    color: styles.map((style) => style.color),
  };
}

async function mainAction(main: Locator, screen: Screen) {
  // Its setup screen's action is a link. An admitted seed sees the file input.
  if (
    'empty' in screen &&
    (await main.getByRole('heading', { name: screen.empty.title, exact: true }).isVisible())
  ) {
    return main.getByRole('link', { name: screen.empty.action, exact: true });
  }
  const action = screen.action;
  return 'label' in action
    ? main.getByLabel(action.label, { exact: true })
    : main.getByRole(action.role, { name: action.name, exact: true });
}

async function screenshot(page: Page, screen: Screen, width: number, theme: Theme) {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    document.scrollingElement?.scrollTo(0, 0);
    document.querySelector('#main-content')?.scrollTo(0, 0);
  });
  await page.screenshot({
    path: resolve(screenshotDirectory, `${screen.name}-${width}-${theme}.png`),
    fullPage: true,
    animations: 'disabled',
    caret: 'initial',
    // Capture all of Studio's vertically scrolling canvas, not just its
    // first viewport. This does not change the width or table overflow.
    style: `
      .studio-viewport, .studio-shell, #main-content { height: auto !important; }
      #main-content { overflow-y: visible !important; }
      nextjs-portal { display: none !important; }
    `,
  });
}

type Viewport = (typeof viewports)[number];
type OwnerFixtures = { browser: Browser; inventoryOrigin: string; ownerSession: StorageState };
type ScreenView = Awaited<ReturnType<typeof openScreen>> & {
  screen: Screen;
  page: Page;
  issues: ReturnType<typeof observePage>;
};

const ownerChecks = {
  async load({ ready, issues }: ScreenView) {
    await expect
      .soft(ready, 'The seeded owner opens the functional screen')
      .toBeVisible({ timeout: 1500 });
    expect(issues).toEqual({
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      failedResponses: [],
    });
  },
  async heading({ page, main, screen }: ScreenView) {
    await expect(page.locator('h1')).toHaveCount(1);
    await expect(main.locator('h1')).toHaveText(screen.title);
  },
  async layout({ page }: ScreenView) {
    expect(
      await page.evaluate(() => {
        const surfaces = [document.scrollingElement, document.querySelector('#main-content')];
        return surfaces.flatMap((surface) =>
          surface && surface.scrollWidth > surface.clientWidth
            ? [
                {
                  surface: surface.tagName,
                  scroll: surface.scrollWidth,
                  width: surface.clientWidth,
                },
              ]
            : []
        );
      }),
      'Neither the document nor the workspace canvas should scroll sideways'
    ).toEqual([]);
  },
  async names({ page }: ScreenView) {
    await checkAccessibleNames(page);
  },
  async copy({ page }: ScreenView) {
    const text = await visibleCopy(page);
    expect(
      internalText.flatMap((pattern) => text.match(pattern) ?? []),
      'Raw internal tokens must not appear as visible text'
    ).toEqual([]);
  },
  async keyboard({ page, main, screen }: ScreenView) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await checkKeyboard(page, await mainAction(main, screen));
  },
};

type OwnerCheck = keyof typeof ownerChecks;
async function visitOwner(
  { browser, inventoryOrigin, ownerSession }: OwnerFixtures,
  screen: Screen,
  viewport: Viewport,
  theme: Theme,
  verify: (view: ScreenView) => Promise<void>
) {
  const page = await browser.newPage({
    baseURL: inventoryOrigin,
    storageState: ownerSession,
    viewport,
    colorScheme: theme,
    timezoneId: 'Asia/Karachi',
  });
  try {
    await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
    const issues = observePage(page);
    const view = await openScreen(page, screen);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await verify({ ...view, page, screen, issues });
  } finally {
    await page.close();
  }
}

for (const screen of screens) {
  for (const viewport of viewports) {
    for (const theme of ['light', 'dark'] as const) {
      const title = `owner · ${screen.name} · ${viewport.width} · ${theme}`;
      test(title, async ({ browser, inventoryOrigin, ownerSession }) => {
        await visitOwner(
          { browser, inventoryOrigin, ownerSession },
          screen,
          viewport,
          theme,
          async (view) => {
            try {
              for (const key of Object.keys(ownerChecks) as OwnerCheck[]) {
                await test.step(key, () => ownerChecks[key](view));
              }
            } finally {
              await screenshot(view.page, screen, viewport.width, theme);
            }
          }
        );
      });
    }
  }
}

test('administrator without the safety grant sees a recall refusal, not the review queue', async ({
  browser,
  inventoryOrigin,
}) => {
  const email = process.env.PHARMACY_E2E_ADMIN_EMAIL;
  if (!email) throw new Error('Set the disposable pharmacy administrator email.');
  const storageState = await actorSession(browser, inventoryOrigin, email, 'Owner command centre');
  const page = await browser.newPage({ baseURL: inventoryOrigin, storageState });
  try {
    const screen = screens.find((screen) => screen.name === 'drap-recalls')!;
    const issues = observePage(page);
    const { main, noAccess } = await openScreen(page, screen);
    await expect(noAccess).toBeVisible();
    await expect(main.getByRole('alert')).toHaveText(
      'Ask your administrator for pharmacy safety access to review recall alerts.'
    );
    await expect(main.getByRole('button', { name: screen.action.name })).toHaveCount(0);
    expect(issues).toEqual({
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      failedResponses: [],
    });
  } finally {
    await page.close();
  }
});

for (const screen of screens) {
  test(`cashier · ${screen.name} has content or the standard access refusal`, async ({
    browser,
    inventoryOrigin,
    cashierSession,
  }) => {
    const page = await browser.newPage({ baseURL: inventoryOrigin, storageState: cashierSession });
    try {
      const issues = observePage(page);
      const { main, noAccess } = await openScreen(page, screen);
      await expect(main.locator('h1')).toHaveText(screen.title);
      expect(issues.pageErrors).toEqual([]);
      expect(issues.failedRequests).toEqual([]);
      const expectedRefusal = (response: (typeof issues.failedResponses)[number]) =>
        response.status === 403 &&
        'clientRead' in screen &&
        new URL(response.url).pathname === `/api/trpc/${screen.clientRead}`;
      const refused = (await noAccess.isVisible()) && issues.failedResponses.some(expectedRefusal);
      expect(
        issues.failedResponses.filter((response) => !refused || !expectedRefusal(response))
      ).toEqual([]);
      expect(
        issues.consoleErrors.filter(
          ({ text, url }) =>
            !refused ||
            !/^Failed to load resource: the server responded with a status of 403(?: |$)/.test(
              text
            ) ||
            !url ||
            !expectedRefusal({ url, status: 403 })
        )
      ).toEqual([]);
    } finally {
      await page.close();
    }
  });
}
