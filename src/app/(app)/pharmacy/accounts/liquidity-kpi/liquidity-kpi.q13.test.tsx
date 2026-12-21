import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import tailwindcss from '@tailwindcss/postcss';
import { fireEvent, render, screen } from '@testing-library/react';
import postcss from 'postcss';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  accounts: [
    { accountCode: 'CASH', currency: 'PKR', closingMinor: '12345' },
    { accountCode: 'BANK', currency: 'PKR', closingMinor: '-7' },
    { accountCode: 'ACCOUNTS_PAYABLE', currency: 'PKR', closingMinor: '-10000' },
  ],
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({ organization: { id: 'org', timezone: 'Asia/Karachi' } }),
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext: async () => ({}) }));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: {
    createCaller: () => ({
      financialStatements: async ({ to }: { to: string }) => ({
        accounts: fixtures.accounts,
        scope: { organizationId: 'org', branchId: 'branch' },
        to: new Date(to),
        freshness: { retrievedAt: new Date('2026-12-01T11:00:00Z') },
      }),
    }),
  },
}));
vi.mock('../branch-picker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../branch-picker')>()),
  loadBranchOptions: async () => [{ id: 'branch', name: 'Demo pharmacy' }],
}));

import LiquidityKpiPage from './page';

const report = () =>
  LiquidityKpiPage({
    searchParams: Promise.resolve({ branch: 'branch', cutoff: '2026-11-30' }),
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function downloadCoverage() {
  const create = vi.fn<(blob: Blob) => string>(() => 'blob:csv');
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: create,
      revokeObjectURL: vi.fn(),
    })
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(await report());
  fireEvent.click(screen.getByRole('button', { name: 'Export KPI CSV' }));

  return create.mock.calls[0]![0].text();
}

describe('Q13 posted cash coverage', () => {
  it('exports paisa as exact, signed two-decimal rupees under plain headers', async () => {
    const csv = await downloadCoverage();
    const [header, row] = csv.split('\r\n');
    const columns = header!.split(',');
    expect(row!.split(',')[columns.indexOf('"Cash in hand (Rs)"')]).toBe('"123.45"');
    expect(row!.split(',')[columns.indexOf('"Cash in bank (Rs)"')]).toBe('"-0.07"');
    expect(csv).not.toMatch(/cash_minor|cutoff_exclusive_utc/);
  });

  it('keeps recorded currencies separate without calling their amounts rupees', async () => {
    const pkr = fixtures.accounts;
    fixtures.accounts = [
      ...pkr,
      { accountCode: 'CASH', currency: 'USD', closingMinor: '900719925474099301' },
    ];
    try {
      const [header, pkrRow, usdRow] = (await downloadCoverage()).split('\r\n');
      const columns = header!.split(',');
      const cash = columns.indexOf('"Cash in hand (recorded currency)"');
      const currency = columns.indexOf('"Currency"');
      expect(pkrRow!.split(',')[currency]).toBe('"PKR"');
      expect(pkrRow!.split(',')[cash]).toBe('"123.45"');
      expect(usdRow!.split(',')[currency]).toBe('"USD"');
      expect(usdRow!.split(',')[cash]).toBe('"9007199254740993.01"');
    } finally {
      fixtures.accounts = pkr;
    }
  });

  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
    ['/usr/bin/chromium', chromium.executablePath()].find(existsSync);

  it.skipIf(!executablePath)(
    'keeps all values visible at 375px and checks the responsive matrix',
    async () => {
      const stylePath = resolve('src/app/globals.css');
      const { css } = await postcss([tailwindcss()]).process(readFileSync(stylePath, 'utf8'), {
        from: stylePath,
      });
      const markup = renderToStaticMarkup(await report());
      const browser = await chromium.launch({ executablePath });
      try {
        const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        for (const width of [375, 768, 1024, 1440]) {
          for (const theme of ['light', 'dark']) {
            await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
            await page.emulateMedia({
              reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference',
            });
            await page.setContent(
              `<!doctype html><html data-theme="${theme}"><head><style>${css}</style></head><body><main class="mx-auto p-4 sm:p-8">${markup}</main></body></html>`
            );
            const details = page.locator('dl').filter({ hasText: '123.45' });
            const table = page.getByRole('table');
            if (width === 375) {
              expect(await details.isVisible()).toBe(true);
              expect(await table.isVisible()).toBe(false);
              const values = await details.locator('dd').evaluateAll((cells) =>
                cells.map((cell) => ({
                  right: cell.getBoundingClientRect().right,
                  width: cell.clientWidth,
                  content: cell.scrollWidth,
                }))
              );
              expect(values).toHaveLength(9);
              expect(
                values.every(({ right, width, content }) => right <= 375 && width >= content)
              ).toBe(true);
            } else {
              expect(await details.isVisible()).toBe(false);
              expect(await table.isVisible()).toBe(true);
            }
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
            if (process.env.Q13_SCREENSHOT_DIR) {
              await page.screenshot({
                path: resolve(process.env.Q13_SCREENSHOT_DIR, `coverage-${width}-${theme}.png`),
                fullPage: true,
              });
            }
          }
        }
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    30_000
  );
});
