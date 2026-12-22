/** DEV-977 visual QA: photographs the real AppShell and pharmacy counter (JSX and CSS) with
 * synthetic data, no Next server or database, at the Studio QA matrix sizes.
 * Run: node scripts/capture-counter-screens.mjs [artifact-directory]
 * Prints one JSON line per screen with the layout facts the counter must keep (no page
 * overflow; at 1366 x 768 every bill line readable and at least five results visible).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { chromium, expect } from '@playwright/test';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifacts = resolve(process.argv[2] ?? resolve(root, 'playwright-artifacts/counter-screens'));
const mocks = resolve(root, 'tests/fixtures/counter-screens-mocks.tsx');
const bundle = await build({
  absWorkingDir: root,
  entryPoints: ['tests/fixtures/counter-screens.tsx'],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
  alias: {
    '@/lib/trpc': mocks,
    'next-auth/react': mocks,
    'next/link': mocks,
    'next/navigation': mocks,
    '@/components/entitlements-provider': mocks,
    '@/lib/auth/sign-out': mocks,
    '@/components/theme-provider': mocks,
    'next/image': resolve(root, 'tests/fixtures/counter-screens-image.tsx'),
    'next/dynamic': resolve(root, 'tests/fixtures/counter-screens-dynamic.tsx'),
  },
  logLevel: 'error',
});
const cssPath = resolve(root, 'src/app/globals.css');
const css = await postcss([tailwind({ base: root })]).process(await readFile(cssPath, 'utf8'), {
  from: cssPath,
});
const fonts = `
@font-face { font-family: 'Instrument Sans'; src: url('/fonts/instrument-sans-400-700-latin.woff2') format('woff2'); font-weight: 400 700; }
@font-face { font-family: 'IBM Plex Mono'; src: url('/fonts/ibm-plex-mono-400-latin.woff2') format('woff2'); font-weight: 400; }
@font-face { font-family: 'IBM Plex Mono'; src: url('/fonts/ibm-plex-mono-500-latin.woff2') format('woff2'); font-weight: 500; }
@font-face { font-family: 'IBM Plex Mono'; src: url('/fonts/ibm-plex-mono-600-latin.woff2') format('woff2'); font-weight: 600; }`;
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://fixture');
  if (url.pathname === '/fixture.js') {
    response.setHeader('Content-Type', 'text/javascript');
    response.end(bundle.outputFiles[0].text);
  } else if (url.pathname === '/fixture.css') {
    response.setHeader('Content-Type', 'text/css');
    response.end(fonts + css.css);
  } else if (url.pathname.startsWith('/fonts/')) {
    response.setHeader('Content-Type', 'font/woff2');
    response.end(await readFile(resolve(root, 'src/app', url.pathname.slice(1))));
  } else {
    response.setHeader('Content-Type', 'text/html');
    response.end(
      '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>'
    );
  }
});
await new Promise((accept) => server.listen(0, '127.0.0.1', accept));
const { port } = server.address();

const SHOTS = [
  // [file, scenario, width, height, options]
  ['a1-bill-1440', 'sale', 1440, 900, {}],
  ['a1-bill-1440-dark', 'sale', 1440, 900, { theme: 'dark' }],
  ['a6-search-1440', 'search', 1440, 900, { type: 'amox' }],
  ['a6-search-1366x768', 'search', 1366, 768, { type: 'amox' }],
  ['a6-staged-1366x768', 'staged', 1366, 768, { type: 'amox', stageWithKeyboard: true }],
  ['bill-1366x768', 'sale', 1366, 768, {}],
  ['paid-1366x768', 'paid', 1366, 768, {}],
  ['paid-375', 'paid', 375, 812, { theme: 'dark', reduced: true }],
  ['bill-1366x768-dark', 'sale', 1366, 768, { theme: 'dark' }],
  ['b5-search-error-1024', 'error', 1024, 768, { type: 'risek' }],
  ['b6-loading-1024', 'loading', 1024, 768, {}],
  ['bill-1024', 'sale', 1024, 768, {}],
  ['empty-1440', 'empty', 1440, 900, {}],
  ['c1-blocked-768', 'blocked', 768, 1024, {}],
  ['c2-sale-768', 'sale', 768, 1024, {}],
  ['c2-sale-768-dark', 'sale', 768, 1024, { theme: 'dark' }],
  ['c3-sale-375', 'sale', 375, 812, {}],
  ['c3-search-375', 'search', 375, 812, { type: 'amox' }],
  ['c3-picked-375', 'search', 375, 812, { type: 'amox', pick: true }],
  ['c3-sale-375-dark', 'sale', 375, 812, { theme: 'dark' }],
  ['repeat-one', 'search', 375, 812, { lines: 1 }],
  ['repeat-twenty', 'search', 375, 812, { lines: 20, theme: 'dark', reduced: true }],
  ['repeat-desktop', 'search', 1440, 900, { lines: 1 }],
  ['more-menu-1024', 'sale', 1024, 768, { more: true }],
  ['keyboard-focus-1440', 'sale', 1440, 900, { tabs: 3 }],
  ['reduced-motion-1440', 'search', 1440, 900, { type: 'amox', reduced: true }],
];
const only = process.env.SHOTS?.split(',');

await mkdir(artifacts, { recursive: true });
// A pinned @playwright/test may expect a different browser build than the one installed.
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}
);
const report = [];
try {
  for (const [file, scenario, width, height, options] of SHOTS) {
    if (only && !only.includes(file)) continue;
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      hasTouch: width === 375 && Boolean(options.lines),
      reducedMotion: options.reduced ? 'reduce' : 'no-preference',
      colorScheme: options.theme === 'dark' ? 'dark' : 'light',
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error.stack ?? error).slice(0, 600)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(
      `http://127.0.0.1:${port}/?scenario=${scenario}&theme=${options.theme ?? 'light'}&lines=${options.lines ?? 0}`
    );
    await page.waitForTimeout(800);
    if (scenario === 'sale' || scenario === 'paid') {
      const cart = page.getByRole('table', { name: 'Cart lines' });
      await expect(cart.getByRole('rowheader')).toContainText([
        'PKR 34.50 per strip',
        'PKR 520.00 per pack',
        'PKR 210.00 per strip',
        'PKR 95.00 per unit',
      ]);
      if (scenario === 'paid') {
        await expect(page.getByLabel('Bill status')).toContainText('Receipt 419');
        await expect(cart.locator('input, button')).toHaveCount(0);
      } else {
        const quantities = cart.getByRole('cell').getByLabel(/^Quantity:/);
        await expect(quantities).toHaveCount(4);
        await expect(quantities.first()).toHaveValue('2');
        await expect(quantities.first()).toBeEditable();
      }
    }
    if (options.type || options.lines) {
      if (options.lines)
        await expect(page.getByLabel('Bill status')).toContainText(`${options.lines} line`);
      const field = page.getByLabel('Scan or search');
      await field.fill(options.type ?? 'amox');
      const results = page.getByRole('list', { name: 'Search results' });
      if (scenario === 'error') {
        await expect(page.locator('[data-counter-results]').getByRole('alert')).toBeVisible();
      } else {
        await expect(results).toBeVisible();
      }
      if (options.pick) {
        await results
          .getByRole('button', { name: /^Quantity or batch first/ })
          .first()
          .click();
      } else if (options.stageWithKeyboard || options.lines) {
        await field.press('ArrowDown');
        await field.press('Shift+Enter');
      }
      if (options.pick || options.stageWithKeyboard || options.lines) {
        await expect(page.getByRole('region', { name: 'Next line' })).toBeVisible();
        await expect(results).toBeHidden();
      }
    }
    if (options.more) {
      await page.getByRole('button', { name: /^(More|Actions)$/ }).click();
      await page.waitForTimeout(200);
    }
    if (options.tabs) {
      await page.locator('body').click({ position: { x: 1, y: 1 } });
      await page.keyboard.press('Shift+Tab');
      for (let index = 0; index < options.tabs; index += 1) await page.keyboard.press('Tab');
      await page.waitForTimeout(200);
    }
    if (options.lines) {
      const bill = page.getByLabel('Bill status');
      const add = page.getByRole('button', { name: /Add to cart/ });
      await expect(add).toBeEnabled();
      await page.keyboard.press('F6');
      await expect(bill).toContainText(`${options.lines + 1} lines`);
      const notice = page.getByRole('status').filter({ hasText: /Amoxicillin.*added/ });
      await expect(notice).toBeVisible();
      // Tap the center directly. Locator.tap() can retry or scroll away from an obstruction.
      const point = await add.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        return { x, y, receivesTap: button.contains(document.elementFromPoint(x, y)) };
      });
      expect(point.receivesTap).toBe(true);
      if (width === 375) await page.touchscreen.tap(point.x, point.y);
      else await page.mouse.click(point.x, point.y);
      await expect(bill).toContainText(`${options.lines + 2} lines`);
    }
    if (width === 375) {
      const status = page.locator('[data-counter-status-line]');
      await expect(status).toBeVisible();
      await expect(status).toContainText('Online');
      const readable = () =>
        status.evaluate(
          (el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
        );
      expect(await readable()).toBe(true);
      if (options.lines) {
        await context.setOffline(true);
        await expect(status).toContainText('Offline');
        expect(await readable()).toBe(true);
        await context.setOffline(false);
        await expect(status).toContainText('Online');
        await page.keyboard.press('F2');
        await expect(page.getByLabel('Scan or search')).toBeFocused();
      }
    }
    await page.evaluate(() => document.fonts.ready);
    const facts = await page.evaluate(() => {
      const visible = (element) => {
        const box = element.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) return false;
        let node = element.parentElement;
        while (node) {
          const style = getComputedStyle(node);
          if (style.overflowY !== 'visible' || style.overflowX !== 'visible') {
            const clip = node.getBoundingClientRect();
            if (box.bottom > clip.bottom + 1 || box.top < clip.top - 1) return false;
          }
          node = node.parentElement;
        }
        if (box.bottom > innerHeight + 1 || box.top < -1) return false;
        // A fixed payment bar or open search panel can cover a row inside its scrollport.
        const middle = box.left + box.width / 2;
        return [box.top + 1, box.bottom - 1].every((y) =>
          element.contains(document.elementFromPoint(middle, y))
        );
      };
      const cut = (element) => element.scrollWidth > element.clientWidth + 1;
      const list = document.querySelector('[aria-label="Search results"]');
      const resultRows = list?.checkVisibility() ? [...list.querySelectorAll(':scope > li')] : [];
      const rows = [...document.querySelectorAll('[aria-label="Cart lines"] tbody tr:first-child')];
      return {
        pageOverflowX: document.documentElement.scrollWidth > innerWidth,
        results: resultRows.length,
        resultsFullyVisible: resultRows.filter(visible).length,
        billLines: rows.length,
        billLinesFullyVisible: rows.filter(visible).length,
        billCellsCut: rows.flatMap((row) => [...row.querySelectorAll('th, td')]).filter(cut).length,
      };
    });
    await page.screenshot({ path: resolve(artifacts, `${file}.png`) });
    report.push({ file, width, height, ...facts, errors: errors.slice(0, 3) });
    console.log(JSON.stringify(report.at(-1)));
    if (file === 'a6-search-1366x768' || file === 'c3-search-375') {
      const minimum = file === 'a6-search-1366x768' ? 5 : 3;
      expect(
        facts.resultsFullyVisible,
        `${file} requires at least ${minimum} fully visible search results, saw ${facts.resultsFullyVisible}`
      ).toBeGreaterThanOrEqual(minimum);
    }
    if (scenario === 'sale' || scenario === 'paid') {
      expect(facts.pageOverflowX, file).toBe(false);
      expect(facts.billCellsCut, file).toBe(0);
      expect(errors, file).toEqual([]);
    }
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}
await writeFile(resolve(artifacts, 'report.json'), JSON.stringify(report, null, 2));
