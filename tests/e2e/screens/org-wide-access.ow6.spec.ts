import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

// OW6 visual QA: the screens the organisation-wide access work changed, as the owner and as a
// person limited to one branch, at 375x812 and 1440x900, light and dark, device scale factor 2.
// Records facts (document overflow, console and network problems, headings) to
// qa/pack4/ow6/report.json instead of failing, so a defect is written down rather than hidden.
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser seed.');
test.describe.configure({ mode: 'default' });

const output = 'qa/pack4/ow6';
const viewports = [
  { width: 375, height: 812 },
  { width: 1440, height: 900 },
] as const;
const themes = ['light', 'dark'] as const;
const screens = [
  { key: 'branch-assignments', route: '/pharmacy/settings/branches' },
  { key: 'team-converted-access', route: '/team' },
  { key: 'recall-screen', route: '/pharmacy/inventory/drap-recalls' },
  { key: 'inventory-recalls', route: '/pharmacy/inventory' },
  { key: 'profit-and-loss', route: '/pharmacy/accounts/profit-loss' },
  { key: 'journal-export', route: '/pharmacy/accounts/journal-evidence-export' },
  { key: 'owner-digest', route: '/pharmacy/reports' },
] as const;
const people = [
  { key: 'owner', email: 'hina.owner@ow6.example.test' },
  { key: 'one-branch', email: 'bilal.onebranch@ow6.example.test' },
] as const;

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
const report: Record<string, unknown>[] = [];

async function signIn(browser: Browser, baseURL: string, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('Set the Pharmacy E2E seed credentials.');
  const context = await browser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    await page.goto('/login');
    const field = page.locator('input[name="password"]');
    await expect(async () => {
      if ((await field.getAttribute('type')) === 'password')
        await page.getByRole('button', { name: 'Show password', exact: true }).click();
      await expect(field).toHaveAttribute('type', 'text', { timeout: 750 });
    }).toPass({ timeout: 30_000 });
    await page.getByLabel('Email', { exact: true }).fill(email);
    await field.fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const destination = page.waitForURL(/\/(dashboard|pharmacy|team)(?:[/?#]|$)/, {
      waitUntil: 'commit',
    });
    const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
    await Promise.race([destination, workspace.waitFor()]);
    if (await workspace.isVisible()) await workspace.click();
    await destination;
    return await context.storageState();
  } finally {
    await context.close();
  }
}

async function capture(page: Page, path: string) {
  const shellHeight = await page
    .locator('.studio-shell')
    .evaluate((shell) => shell.clientHeight)
    .catch(() => 0);
  await page.screenshot({
    path,
    fullPage: true,
    animations: 'disabled',
    // The shell scrolls inside the viewport. Expand it only for the capture.
    style: `
      .studio-viewport { height: auto !important; min-height: 100dvh; }
      .studio-shell { height: auto !important; min-height: ${shellHeight}px; }
      .studio-canvas { overflow-y: visible !important; }
      nextjs-portal { visibility: hidden !important; }
    `,
  });
}

test.afterAll(async () => {
  if (report.length === 0) return;
  await mkdir(resolve(output), { recursive: true });
  await writeFile(resolve(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
});

for (const person of people) {
  test.describe(person.key, () => {
    let state: StorageState;
    test.beforeAll(async ({ browser, baseURL }) => {
      test.setTimeout(120_000);
      state = await signIn(browser, baseURL!, person.email);
    });

    for (const screen of screens) {
      for (const { width, height } of viewports) {
        for (const theme of themes) {
          test(`${person.key} ${screen.key} ${width} ${theme}`, async ({ browser, baseURL }) => {
            const context = await browser.newContext({
              baseURL,
              storageState: state,
              viewport: { width, height },
              deviceScaleFactor: 2,
              colorScheme: theme,
            });
            try {
              await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
              const page = await context.newPage();
              const problems: string[] = [];
              page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
              page.on('console', (message) => {
                if (message.type() === 'error') problems.push(`console: ${message.text()}`);
              });
              page.on('response', (response) => {
                if (response.status() >= 400)
                  problems.push(`${response.status()} ${new URL(response.url()).pathname}`);
              });
              const response = await page.goto(screen.route, { waitUntil: 'load' });
              await page.waitForLoadState('networkidle').catch(() => undefined);
              // The converted-access review is a client query that lands after the page loads.
              if (screen.key === 'team-converted-access')
                await page
                  .getByLabel('Converted all-branches access')
                  .waitFor({ timeout: 10_000 })
                  .catch(() => undefined);
              await page.evaluate(() => document.fonts.ready.then(() => undefined));
              await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
              const facts = await page.evaluate(() => {
                const root = document.documentElement;
                const canvas = document.querySelector('[data-slot="app-canvas"]');
                return {
                  url: location.pathname,
                  h1: [...document.querySelectorAll('h1')].map((h) => h.textContent?.trim()),
                  overflowX: Math.max(
                    root.scrollWidth - root.clientWidth,
                    document.body.scrollWidth - root.clientWidth,
                    canvas ? canvas.scrollWidth - canvas.clientWidth : 0
                  ),
                };
              });
              const file = `${screen.key}-${width}-${theme}.png`;
              await mkdir(resolve(output, person.key), { recursive: true });
              await capture(page, resolve(output, person.key, file));
              report.push({
                person: person.key,
                screen: screen.key,
                width,
                theme,
                status: response?.status(),
                ...facts,
                problems: problems.filter(
                  (problem) => !/_next\/webpack-hmr|favicon|react-devtools/i.test(problem)
                ),
              });
            } finally {
              await context.close();
            }
          });
        }
      }
    }
  });
}
