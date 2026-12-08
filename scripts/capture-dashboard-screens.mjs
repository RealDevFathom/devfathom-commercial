/** PR 2551 visual QA: photographs the real AppShell and pharmacy owner dashboard (JSX and CSS)
 * with synthetic data, no Next server or database, at the Studio QA matrix sizes.
 * Run: node scripts/capture-dashboard-screens.mjs [artifact-directory]
 * Prints one JSON line per screen with its layout facts (no page overflow, console errors).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { chromium } from '@playwright/test';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifacts = resolve(process.argv[2] ?? resolve(root, 'qa/pharmacy/dashboard-sales-views'));
const mocks = resolve(root, 'tests/fixtures/dashboard-screens-mocks.tsx');
const bundle = await build({
  absWorkingDir: root,
  entryPoints: ['tests/fixtures/dashboard-screens.tsx'],
  bundle: true,
  write: false,
  outdir: 'out',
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
    response.end(bundle.outputFiles.find((f) => f.path.endsWith('.js')).text);
  } else if (url.pathname === '/fixture.css') {
    response.setHeader('Content-Type', 'text/css');
    // Global Studio CSS, then the CSS modules the dashboard imports.
    response.end(
      fonts +
        css.css +
        bundle.outputFiles
          .filter((f) => f.path.endsWith('.css'))
          .map((f) => f.text)
          .join('\n')
    );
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
await new Promise((accept) => server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', accept));
const { port } = server.address();
if (process.env.SERVE_ONLY) {
  console.log('serving on', port);
  await new Promise(() => undefined);
}

const SHOTS = [
  // [file, query, width, options]
];
for (const width of [375, 768, 1024, 1440])
  for (const theme of ['light', 'dark']) {
    SHOTS.push([`live-today-${width}-${theme}`, 'view=live&preset=today', width, { theme }]);
    SHOTS.push([`all-time-${width}-${theme}`, 'view=all-time&preset=all', width, { theme }]);
  }
SHOTS.push(
  ['live-last-month-1440-light', 'view=live&preset=last-month', 1440, {}],
  [
    'all-time-custom-range-1024-light',
    'view=all-time&preset=custom&from=2026-06-01&to=2026-07-31',
    1024,
    {},
  ],
  [
    'all-time-custom-range-375-dark',
    'view=all-time&preset=custom&from=2026-06-01&to=2026-07-31',
    375,
    { theme: 'dark' },
  ],
  ['all-time-branch-canal-768-light', 'view=all-time&preset=all', 768, { branch: 'Canal Road' }],
  ['no-money-access-1024-light', 'view=live&preset=today', 1024, { financial: false }],
  ['keyboard-focus-1440-light', 'view=live&preset=today', 1440, { focus: 'All-time sales' }],
  ['reduced-motion-1440-dark', 'view=all-time&preset=all', 1440, { theme: 'dark', reduced: true }]
);
const only = process.env.SHOTS?.split(',');

await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}
);
const report = [];
try {
  for (const [file, query, width, options] of SHOTS) {
    if (only && !only.includes(file)) continue;
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      deviceScaleFactor: 1,
      reducedMotion: options.reduced ? 'reduce' : 'no-preference',
      colorScheme: options.theme === 'dark' ? 'dark' : 'light',
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error.stack ?? error).slice(0, 600)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const extra = `theme=${options.theme ?? 'light'}${options.financial === false ? '&financial=false' : ''}`;
    await page.goto(`http://127.0.0.1:${port}/dashboard?${query}&${extra}`);
    await page.waitForTimeout(900);
    if (options.branch) {
      await page
        .getByRole('group', { name: 'Dashboard branch' })
        .getByRole('button', { name: options.branch })
        .click();
      await page.waitForTimeout(400);
    }
    if (options.focus) {
      await page.getByRole('button', { name: options.focus }).focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await page.waitForTimeout(200);
    }
    // The canvas scrolls inside the shell, so grow the viewport to the content to photograph it all.
    const height = await page.evaluate(() => {
      const scrollers = [...document.querySelectorAll('*')].filter(
        (n) =>
          n.scrollHeight > n.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(n).overflowY)
      );
      const extra = scrollers.reduce((m, n) => Math.max(m, n.scrollHeight - n.clientHeight), 0);
      return Math.max(innerHeight, document.documentElement.scrollHeight) + extra;
    });
    await page.setViewportSize({ width, height: Math.min(height + 160, 8000) });
    await page.waitForTimeout(300);
    const facts = await page.evaluate(() => ({
      pageOverflowX: document.documentElement.scrollWidth > innerWidth,
      view:
        document.querySelector('[aria-label="Sales view"] [aria-pressed="true"]')?.textContent ??
        null,
      period: document.querySelector('[aria-label="Sales period"] p')?.textContent ?? null,
      search: location.search,
    }));
    await page.screenshot({ path: resolve(artifacts, `${file}.png`) });
    report.push({ file, width, ...facts, errors: errors.slice(0, 3) });
    console.log(JSON.stringify(report.at(-1)));
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}
await writeFile(resolve(artifacts, 'report.json'), JSON.stringify(report, null, 2) + '\n');
