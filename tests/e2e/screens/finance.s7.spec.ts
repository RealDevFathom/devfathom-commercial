import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import { screenOwner } from './screen-owner';

const fixture = screenOwner('s7', 'template');
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');
// This spec owns the viewport matrix, so the separate emulated-mobile project would duplicate it.
test.skip(({ isMobile }) => Boolean(isMobile), 'The finance width matrix is defined in this spec.');
test.describe.configure({ mode: 'default', timeout: 120_000 });

const route = '/pharmacy/finance';
// The single-destination Accounts group renders its destination label, Finance.
const menuName = 'Finance';
let ownerCookies: Awaited<ReturnType<BrowserContext['cookies']>>;

const widths = [375, 768, 1024, 1440] as const;
const themes = ['light', 'dark'] as const;

test.afterAll(() => fixture.teardown());
test.beforeAll(async ({ baseURL, browser }) => {
  await fixture.setup(baseURL);
  const signInPage = await browser.newPage({ baseURL });
  try {
    await signIn(signInPage, fixture.email);
    ownerCookies = await signInPage.context().cookies();
  } finally {
    await signInPage.close();
  }
});

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required.');
  await page.goto('/login');
  // The reveal control proves the sign-in form is hydrated before submission.
  await expect(async () => {
    const field = page.getByLabel('Password', { exact: true });
    if ((await field.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(field).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  await expect
    .poll(
      async () =>
        /\/(dashboard|pharmacy)(?:\/|$|\?)/.test(page.url()) || (await workspace.isVisible()),
      {
        timeout: 30_000,
      }
    )
    .toBe(true);
  if (await workspace.isVisible()) await workspace.click();
  await expect(page).toHaveURL(/\/(dashboard|pharmacy)(?:\/|$|\?)/);
}

async function openFinance(page: Page) {
  const failures: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => failures.push(`page: ${error.message}`));
  page.on('requestfailed', (request) =>
    failures.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`)
  );
  page.on('response', (response) => {
    if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
  });

  const response = await page.goto(route);
  expect(response?.ok()).toBe(true);
  expect(new URL(page.url()).pathname).toBe(route);
  await expect(page.getByRole('heading', { name: menuName, level: 1, exact: true })).toBeVisible();
  return failures;
}

function postTransaction(page: Page) {
  return page.getByRole('button', { name: 'Post transaction', exact: true });
}

async function readyFinance(page: Page) {
  await expect(postTransaction(page)).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Journals and financial statements' })
  ).toBeVisible();
  await expect(page.getByText(/Loading (valuation|true profit|ledger reports)/i)).toHaveCount(0);
}

async function checkAccessibleNames(page: Page) {
  const controls = page
    .locator(
      'button, a[href], input:not([type=hidden]), select, textarea, [contenteditable=true], ' +
        '[role=button], [role=link], [role=checkbox], [role=combobox], [role=listbox], ' +
        '[role=radio], [role=searchbox], [role=slider], [role=spinbutton], [role=switch], [role=textbox]'
    )
    .filter({ visible: true });
  for (const control of await controls.all()) {
    // SelectField's native form bridge is intentionally hidden from accessibility.
    if (await control.evaluate((node) => Boolean(node.closest('[aria-hidden=true], [inert]'))))
      continue;
    const description = await control.evaluate(
      (node) => node.getAttribute('name') ?? node.id ?? node.tagName
    );
    await expect.soft(control, `Accessible name for ${description}`).toHaveAccessibleName(/\S/, {
      timeout: 1_000,
    });
  }
}

async function checkKeyboard(page: Page) {
  const action = postTransaction(page);
  await expect(action).toBeEnabled();
  const outline = () =>
    action.evaluate((node) => {
      const { outlineStyle, outlineWidth, outlineColor, boxShadow } = getComputedStyle(node);
      return { outlineStyle, outlineWidth, outlineColor, boxShadow };
    });
  const before = await outline();
  const visited = await page.evaluateHandle(() => ({
    entries: new Map<Element, string>(),
    previous: null as Element | null,
  }));
  try {
    for (let step = 0; step < 180; step++) {
      await page.keyboard.press('Tab');
      if (await action.evaluate((node) => node === document.activeElement)) break;
      const repeated = await visited.evaluate((seen) => {
        let active = document.activeElement!;
        while (active.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        // Native date fields expose several Tab stops through the same element.
        if (active === seen.previous) return false;
        seen.previous = active;
        if (seen.entries.has(active)) return true;
        seen.entries.set(
          active,
          `${active.tagName} ${active.getAttribute('aria-label') ?? active.getAttribute('name') ?? active.textContent?.trim().slice(0, 50)}`
        );
        return false;
      });
      if (repeated) break;
    }
    const order = await visited.evaluate((seen) => [...seen.entries.values()]);
    await expect(
      action,
      `Tab reaches Post transaction without cycling. Visited: ${order.join(' → ')}`
    ).toBeFocused();
    await expect(action).toBeInViewport();
    expect(await action.evaluate((node) => node.matches(':focus-visible'))).toBe(true);
    const focused = await outline();
    const hasOutline =
      !['none', 'hidden'].includes(focused.outlineStyle) &&
      parseFloat(focused.outlineWidth) > 0 &&
      !['transparent', 'rgba(0, 0, 0, 0)'].includes(focused.outlineColor);
    expect(focused).not.toEqual(before);
    expect(
      hasOutline || (focused.boxShadow !== 'none' && focused.boxShadow !== before.boxShadow)
    ).toBe(true);
  } finally {
    await visited.dispose();
  }
}

const internalText = {
  'raw ID':
    /\b(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|c[a-z0-9]{24}|(?:org|branch|user|role|module|txn|journal|acct)_[a-z0-9_]+)\b/i,
  'missing value': /\b(?:undefined|null|NaN)\b/,
  'UTC time':
    /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]00:?00)|\d{1,2}:\d{2}(?::\d{2})?\s*(?:UTC|GMT|Z))\b/,
};

async function visibleCopy(page: Page) {
  return page.locator('body').evaluate((body) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const visible: string[] = [];
    while (walker.nextNode()) {
      const text = walker.currentNode;
      const parent = text.parentElement;
      if (
        !text.textContent?.trim() ||
        !parent ||
        parent.closest('script, style, noscript, [hidden], [aria-hidden=true], .sr-only') ||
        getComputedStyle(parent).visibility !== 'visible'
      )
        continue;
      range.selectNodeContents(text);
      // Use source text to distinguish an enum like CASH from the heading Cash styled uppercase.
      if (range.getClientRects().length) visible.push(text.textContent.trim());
    }
    return visible.join(' ');
  });
}

async function capture(page: Page, width: number, theme: string) {
  // Full-page screenshots otherwise stop at the bottom of the viewport-sized Studio canvas.
  // Expand only the outer scrolling shell, keeping the theme and bounded tables.
  // The development inspector is not part of the Finance screen.
  await page.screenshot({
    path: resolve('qa/pack4/s7', `finance-${width}-${theme}.png`),
    fullPage: true,
    animations: 'disabled',
    style:
      '.studio-viewport, .studio-shell { height: auto !important; } ' +
      '.studio-canvas { overflow: visible !important; } nextjs-portal { display: none !important; }',
  });
}

for (const width of widths) {
  for (const theme of themes) {
    test(`owner sees Finance at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
      await page.context().addCookies(ownerCookies);
      const failures = await openFinance(page);
      await readyFinance(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('h1')).toHaveCount(1);
      await expect(page.locator('h1')).toHaveText(menuName);
      const sideScroll = await page.evaluate(() =>
        [document.documentElement, document.body, document.querySelector('main')!].map(
          (node) => node.scrollWidth - node.clientWidth
        )
      );
      expect
        .soft(sideScroll, 'Document, body and application canvas must not scroll sideways')
        .toEqual([0, 0, 0]);

      await checkAccessibleNames(page);
      const text = await visibleCopy(page);
      for (const [kind, pattern] of Object.entries(internalText)) {
        const match = text.match(pattern);
        const start = match?.index ?? 0;
        expect
          .soft(
            match?.[0],
            `Visible text must not expose a ${kind}${match ? `: ${text.slice(Math.max(0, start - 70), start + 75)}` : ''}`
          )
          .toBeUndefined();
      }
      await capture(page, width, theme);
      await checkKeyboard(page);
      expect(failures, 'Finance load errors and failed requests').toEqual([]);
    });
  }
}

test('cashier gets Finance or its standard no-access state, never an error', async ({
  context,
  page: signInPage,
}) => {
  await signIn(signInPage, PHARMACY_E2E.cashierEmail);
  await signInPage.close();
  const page = await context.newPage();
  const failures = await openFinance(page);
  const refusal = page.getByText('Ask your workspace owner for finance access.', { exact: true });
  await expect(postTransaction(page).or(refusal)).toBeVisible();
  if (await refusal.isVisible()) await expect(postTransaction(page)).toHaveCount(0);
  else await readyFinance(page);
  await expect(
    page.getByRole('heading', { name: /Finance could not load|Something went wrong/ })
  ).toHaveCount(0);
  expect(failures, 'Cashier Finance load errors and failed requests').toEqual([]);
});

const copyFindings = {
  'permission key': {
    pattern: /\b[a-z][a-z0-9-]*:(?:[a-zA-Z][a-zA-Z0-9-]*|\*)(?=$|[\s.,;:?!)}\]])/g,
    known: [] as string[],
  },
  'raw enum': {
    pattern:
      /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|ADMIN|EMPLOYEE|ACTIVE|INACTIVE|POSTED|REVERSED|UNMATCHED|MATCHED|PARTIAL|CLOSED|OPEN|REOPENED|PUBLISHED|DRAFT|SUPERSEDED|INCLUSIVE|EXCLUSIVE|EXPENSE|INCOME|DEBIT|CREDIT|CASH|BANK|CARD|WALLET)\b/g,
    known: ['CASH', 'BANK'],
  },
};

for (const [kind, { pattern, known }] of Object.entries(copyFindings)) {
  test(`owner Finance does not display a ${kind}`, async ({ context }) => {
    await context.addCookies(ownerCookies);
    const observations: { width: number; theme: string; matches: string[] }[] = [];
    for (const width of widths) {
      for (const theme of themes) {
        const page = await context.newPage();
        try {
          await page.setViewportSize({ width, height: 900 });
          await page.emulateMedia({ colorScheme: theme });
          await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
          await openFinance(page);
          await readyFinance(page);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const matches = (await visibleCopy(page)).match(pattern) ?? [];
          expect(
            matches.filter((match) => !known.includes(match)),
            `New ${kind} at ${width}px in ${theme}`
          ).toEqual([]);
          observations.push({ width, theme, matches });
        } finally {
          await page.close();
        }
      }
    }
    if (kind === 'raw enum') {
      // The financial statements explanation still prints CASH and BANK.
      test.fail();
    }
    for (const { width, theme, matches } of observations) {
      expect.soft(matches[0], `Visible ${kind} at ${width}px in ${theme}`).toBeUndefined();
    }
  });
}
