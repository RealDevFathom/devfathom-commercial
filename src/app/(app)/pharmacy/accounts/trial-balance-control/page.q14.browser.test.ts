// @vitest-environment node
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import tailwind from '@tailwindcss/postcss';
import { chromium, type Browser } from 'playwright';
import postcss from 'postcss';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import TrialBalanceControlPage from './page';

const { readStatements } = vi.hoisted(() => ({ readStatements: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({
    session: { user: { id: 'q14-user', organizationId: 'q14-org', role: 'ADMIN' } },
    organization: { id: 'q14-org', timezone: 'Asia/Karachi' },
    support: null,
  }),
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({
    session: { user: { id: 'q14-user', organizationId: 'q14-org', role: 'ADMIN' } },
    db: {
      pharmacyBranch: { findMany: async () => [{ id: 'q14-branch', name: 'Example Pharmacy' }] },
    },
  }),
}));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: { createCaller: () => ({ financialStatements: readStatements }) },
}));

const executablePath = process.env.Q14_CHROMIUM_PATH;
const suite = executablePath ? describe : describe.skip;
const accounts = [
  {
    accountCode: 'CASH',
    currency: 'PKR',
    openingMinor: '100',
    debitMinor: '84217',
    creditMinor: '0',
    closingMinor: '84317',
  },
  {
    accountCode: 'SALES_REVENUE',
    currency: 'PKR',
    openingMinor: '-100',
    debitMinor: '0',
    creditMinor: '84217',
    closingMinor: '-84317',
  },
];

suite('Q14 trial balance responsive rendering', () => {
  let browser: Browser;
  let html: string;
  let css: string;

  beforeAll(async () => {
    browser = await chromium.launch({ executablePath });
    readStatements.mockImplementation(async ({ from, to }) => ({
      accounts,
      scope: { organizationId: 'q14-org', branchId: 'q14-branch' },
      from: new Date(from),
      to: new Date(to),
      freshness: { retrievedAt: new Date('2026-02-04T03:04:05Z') },
    }));
    html = renderToStaticMarkup(
      await TrialBalanceControlPage({
        searchParams: Promise.resolve({
          branch: 'q14-branch',
          from: '2026-02-02',
          to: '2026-02-03',
        }),
      })
    );
    const globals = resolve('src/app/globals.css');
    css = (await postcss([tailwind()]).process(await readFile(globals, 'utf8'), { from: globals }))
      .css;
    for (const [family, weight, filename] of [
      ['Instrument Sans', '400 700', 'instrument-sans-400-700-latin.woff2'],
      ['IBM Plex Mono', '400', 'ibm-plex-mono-400-latin.woff2'],
    ]) {
      const data = await readFile(resolve('src/app/fonts', filename!));
      css += `@font-face{font-family:"${family}";font-weight:${weight};src:url(data:font/woff2;base64,${data.toString('base64')}) format("woff2")}`;
    }
  }, 20000);

  afterAll(async () => {
    await browser?.close();
  });

  it.each(
    [375, 768, 1024, 1440].flatMap((width) =>
      (['light', 'dark'] as const).map((theme) => ({ width, theme }))
    )
  )('renders readable amounts at $width px in $theme mode', async ({ width, theme }) => {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      colorScheme: theme,
      reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
    });
    try {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setContent(
        `<!doctype html><html data-theme="${theme}"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="mx-auto min-w-0 max-w-full p-4 lg:p-8">${html}</main></body></html>`
      );
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const submit = page.getByRole('button', { name: 'Read control' });
      const to = page.getByLabel('To, inclusive (PKT)');
      await to.focus();
      for (let i = 0; i < 4; i++) {
        await page.keyboard.press('Tab');
        if (await submit.evaluate((button) => button.matches(':focus-visible'))) break;
      }
      expect(await submit.evaluate((button) => button.matches(':focus-visible'))).toBe(true);
      const amounts = await page
        .getByText('842.17', { exact: true })
        .filter({ visible: true })
        .all();
      expect(amounts).toHaveLength(4);
      if (width === 375) {
        for (const amount of amounts) {
          const box = (await amount.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
        }
        const debit = (await page
          .getByText('Movement debit', { exact: true })
          .filter({ visible: true })
          .boundingBox())!;
        const credit = (await page
          .getByText('Movement credit', { exact: true })
          .filter({ visible: true })
          .boundingBox())!;
        expect(credit.y).toBeGreaterThan(debit.y);
      } else {
        expect(await page.getByRole('table').count()).toBe(2);
      }
      expect(errors).toEqual([]);
      await submit.evaluate((button) => button.blur());
      const evidence = process.env.Q14_SCREENSHOT_DIR;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await page.screenshot({
          path: resolve(evidence, `trial-balance-${width}-${theme}.png`),
          fullPage: true,
        });
      }
    } finally {
      await page.close();
    }
  });
});
