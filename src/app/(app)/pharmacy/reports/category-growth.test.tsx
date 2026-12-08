import { existsSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from '@playwright/test';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { expect, it, vi } from 'vitest';
import { readPharmacyCategoryGrowthReport } from '@/lib/pharmacy/category-growth-report';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import { CategoryGrowth } from './category-growth';

async function markup() {
  const db = {
    $queryRaw: vi.fn().mockResolvedValue([
      { branchId: 'east', category: 'OTC', salesMinor: 1001, units: 1, branchSalesMinor: 3000 },
      {
        branchId: 'east',
        category: 'COSMETICS',
        salesMinor: 999,
        units: 2,
        branchSalesMinor: 3000,
      },
    ]),
  };
  const from = '2026-10-01',
    to = '2026-10-07';
  const [report] = await readPharmacyCategoryGrowthReport(db as never, 'fixture', {
    branchIds: ['east'],
    from,
    to: '2026-10-08',
    configuration: [],
  });
  return renderToStaticMarkup(
    <CategoryGrowth
      {...{ from, to, report }}
      choices={[]}
      branchName="East"
      money={formatMinor}
      backHref="/pharmacy/reports?branch=east"
      notice=""
    />
  );
}

it('renders the existing category report fixture with receipt rounding and unset configuration', async () => {
  const div = document.createElement('div');
  div.innerHTML = await markup();
  expect(div.textContent).toContain('East');
  expect(div.textContent).toContain('Business dates 2026-10-01 to 2026-10-07, inclusive');
  expect(div.textContent).toContain('Total branch sales: 30.00');
  expect(div.textContent).toContain('OTC medicines10.01 · 33.4%');
  expect(div.textContent).toContain('Front-shop (cosmetics and other non-drug items)9.99 · 33.3%');
  expect(div.textContent).toContain('Returns are not deducted');
  expect(div.textContent).toContain('Shelf productivityNot set up yetTarget gapNot set up yet');
});

const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  ['/usr/bin/chromium', chromium.executablePath()].find(existsSync);
it.skipIf(!executablePath)(
  'keeps Category Growth in view with keyboard focus across Studio themes and widths',
  async () => {
    const html = await markup();
    const css = await postcss([tailwind()]).process(readFileSync('src/app/globals.css', 'utf8'), {
      from: 'src/app/globals.css',
    });
    const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      for (const width of [375, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ['light', 'dark']) {
          for (const reducedMotion of ['reduce', 'no-preference'] as const) {
            await page.emulateMedia({ reducedMotion });
            await page.setContent(
              `<!doctype html><html data-theme="${theme}"><style>${css.css}</style><main class="px-4">${html}</main></html>`
            );
            await page.keyboard.press('Tab');
            expect(
              await page
                .getByRole('link', { name: 'Back to report filters' })
                .evaluate(
                  (e) => e.matches(':focus-visible') && getComputedStyle(e).boxShadow !== 'none'
                )
            ).toBe(true);
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
            ).toBe(true);
            expect(await page.locator('dd').first().isVisible()).toBe(true);
            if (process.env.REPORT_ARTIFACT_DIR && reducedMotion === 'no-preference')
              await page.screenshot({
                path: `${process.env.REPORT_ARTIFACT_DIR}/category-growth-${width}-${theme}.png`,
              });
          }
        }
      }
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  60_000
);
