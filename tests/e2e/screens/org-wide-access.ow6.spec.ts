import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import sharp from 'sharp';

// OW6 visual QA: the screens the organisation-wide access work changed, as the owner and as a
// person limited to one branch, at 375x812 and 1440x900, light and dark, device scale factor 2.
// Every run asserts the facts (HTTP 200, one H1, no horizontal overflow, no console, page or network
// errors). Image files and report.json are written only when OW6_CAPTURE=1, which
// playwright.ow6-screens.config.ts sets; any other config (for example the default one with
// PHARMACY_E2E=1) runs the assertions and leaves the committed evidence untouched.
// Capture rule: a page up to 4x the viewport height (3x for team-converted-access) is one full-page PNG. A taller page is two
// PNGs instead: the top of the page at viewport height, and a clip of the section this work changed.
// 375 wide is captured at device scale factor 2, 1440 wide at 1.
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser seed.');
test.describe.configure({ mode: 'default' });

const output = 'qa/pack4/ow6';
const capturing = process.env.OW6_CAPTURE === '1';
const TALL_FACTOR = 4;
// Screens cropped from a lower height than the default, because the folder was still over 5 MB
// after the two tallest pages were cropped. Next-tallest first.
const TALL_FACTOR_OVERRIDE: Record<string, number> = { 'team-converted-access': 3 };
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
// The section each very tall page changed, clipped for the second capture. Any other tall page
// falls back to its first section card.
const changedSection: Record<string, (page: Page) => Locator> = {
  // The digest settings card, or its owner-only refusal when the person may not manage digests.
  'owner-digest': (page) =>
    page
      .locator('[data-slot="section-card"]')
      .filter({ has: page.getByRole('heading', { name: 'Daily owner digest' }) })
      .first(),
  // The recall rows: the "n/m branches acknowledged" count and "No branch to acknowledge".
  'inventory-recalls': (page) =>
    page
      .locator('[data-slot="section-card"]')
      .filter({ has: page.getByRole('heading', { name: 'Recalls and quarantine' }) })
      .locator('div.space-y-2')
      .filter({ hasText: /acknowledge/ })
      .first(),
};
changedSection['team-converted-access'] = (page) =>
  // The converted-access review card the owner sees; the one-branch person has none, so the
  // fallback (first section card) is captured.
  page
    .locator('[data-slot="section-card"]')
    .filter({ has: page.getByLabel('Converted all-branches access') })
    .first();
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

const HIDE_DEV_OVERLAY = 'nextjs-portal { visibility: hidden !important; }';
// The shell scrolls inside the viewport. Expand it only for a full-height or clipped capture.
const expandedStyle = (shellHeight: number) => `
  .studio-viewport { height: auto !important; min-height: 100dvh; }
  .studio-shell { height: auto !important; min-height: ${shellHeight}px; }
  .studio-canvas { overflow-y: visible !important; }
  ${HIDE_DEV_OVERLAY}
`;

type Written = { kind: 'full' | 'top' | 'section'; file: string; format: 'png' } & {
  pixelWidth: number;
  pixelHeight: number;
  bytes: number;
};

// Palette PNG at maximum compression: the only image format used under qa/, kept small.
async function write(kind: Written['kind'], image: Buffer, dir: string, file: string) {
  const { data, info } = await sharp(image)
    .png({ palette: true, compressionLevel: 9, effort: 10 })
    .toBuffer({ resolveWithObject: true });
  await mkdir(resolve(output, dir), { recursive: true });
  await writeFile(resolve(output, dir, file), data);
  return {
    kind,
    file: `${dir}/${file}`,
    format: 'png' as const,
    pixelWidth: info.width,
    pixelHeight: info.height,
    bytes: data.length,
  };
}

async function capture(
  page: Page,
  screenKey: string,
  person: string,
  stem: string,
  viewportHeight: number
): Promise<{ documentHeight: number; written: Written[] }> {
  const { shellHeight, documentHeight } = await page.evaluate(() => {
    const shell = document.querySelector('.studio-shell');
    const canvas = document.querySelector('.studio-canvas');
    const chrome = shell && canvas ? shell.clientHeight - canvas.clientHeight : 0;
    return {
      shellHeight: shell?.clientHeight ?? 0,
      documentHeight: Math.max(
        document.documentElement.scrollHeight,
        canvas ? canvas.scrollHeight + chrome : 0
      ),
    };
  });
  if (!capturing) return { documentHeight, written: [] };
  const written: Written[] = [];
  if (documentHeight <= (TALL_FACTOR_OVERRIDE[screenKey] ?? TALL_FACTOR) * viewportHeight) {
    const image = await page.screenshot({
      fullPage: true,
      animations: 'disabled',
      style: expandedStyle(shellHeight),
    });
    written.push(await write('full', image, person, `${stem}.png`));
    return { documentHeight, written };
  }
  const top = await page.screenshot({
    animations: 'disabled',
    style: HIDE_DEV_OVERLAY,
  });
  written.push(await write('top', top, person, `${stem}-top.png`));
  const pick = changedSection[screenKey];
  let section = pick ? pick(page) : page.locator('[data-slot="section-card"]').first();
  if ((await section.count()) === 0) section = page.locator('[data-slot="section-card"]').first();
  const clip = await section.screenshot({
    animations: 'disabled',
    style: expandedStyle(shellHeight),
  });
  written.push(await write('section', clip, person, `${stem}-section.png`));
  return { documentHeight, written };
}

test.afterAll(async () => {
  if (!capturing || report.length === 0) return;
  await mkdir(resolve(output), { recursive: true });
  const files = report.flatMap((row) => (row.files as Written[] | undefined) ?? []);
  const summary = {
    summary: {
      captures: report.length,
      imageFiles: files.length,
      imageBytes: files.reduce((total, file) => total + file.bytes, 0),
    },
  };
  await writeFile(
    resolve(output, 'report.json'),
    `${JSON.stringify([...report, summary], null, 2)}\n`
  );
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
              deviceScaleFactor: width === 375 ? 2 : 1,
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
              const stem = `${screen.key}-${width}-${theme}`;
              const { documentHeight, written } = await capture(
                page,
                screen.key,
                person.key,
                stem,
                height
              );
              const problemsSeen = problems.filter(
                (problem) => !/_next\/webpack-hmr|favicon|react-devtools/i.test(problem)
              );
              report.push({
                person: person.key,
                screen: screen.key,
                width,
                theme,
                status: response?.status(),
                ...facts,
                problems: problemsSeen,
                documentHeight,
                files: written,
              });
              expect(response?.status()).toBe(200);
              expect(facts.h1).toHaveLength(1);
              expect(facts.overflowX).toBe(0);
              expect(problemsSeen).toEqual([]);
            } finally {
              await context.close();
            }
          });
        }
      }
    }
  });
}
