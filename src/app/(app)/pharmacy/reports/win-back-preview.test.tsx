import { existsSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from '@playwright/test';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import type { WinBackPreview } from '@/lib/pharmacy/winback-preview';
import { WinBackPreviewView } from './win-back-preview';

const preview: WinBackPreview = {
  branchId: 'east',
  pageSize: 50,
  page: 2,
  pageCount: 3,
  total: 120,
  scoredCustomers: 400,
  winBackChurnScorePercent: 60,
  segmentCounts: { CHAMPION: 10, LOYAL: 20, PROMISING: 30, NEEDS_ATTENTION: 300, AT_RISK: 40 },
  offerTemplateAvailable: true,
  kindCounts: { REFILL_DUE_UTILITY: 1, NON_DRUG_MARKETING: 1 },
  items: [
    {
      customerId: 'a',
      displayName: 'Ayesha',
      segment: 'AT_RISK',
      lastPurchaseDate: '2026-08-10',
      kind: 'NON_DRUG_MARKETING',
      text: 'Save on personal-care essentials. Reply STOP to opt out.',
      includesOffer: true,
      churnScore: 80,
      observedValueMinor: 1_234_567,
    },
    {
      customerId: 'b',
      displayName: 'Bilal',
      segment: 'LOYAL',
      lastPurchaseDate: null,
      kind: 'REFILL_DUE_UTILITY',
      text: 'Your refill may be due soon. Reply YES if you would like the pharmacy team to contact you.',
      includesOffer: false,
      churnScore: 70,
      observedValueMinor: 5_000,
    },
  ],
};

const base = {
  money: (minor: number | null) => (minor == null ? '—' : `PKR ${formatMinor(minor)}`),
  backHref: '/pharmacy/reports?branch=east',
  pageHref: (page: number) => `/pharmacy/reports?section=win-back-preview&page=${page}`,
  choiceHref: (id: string) => `/pharmacy/reports?branch=${id}&section=win-back-preview`,
  notice: 'Choose an available branch to preview.',
  choices: [{ id: 'east', name: 'East' }],
};
const render = (props: Partial<Parameters<typeof WinBackPreviewView>[0]>) => {
  const div = document.createElement('div');
  div.innerHTML = renderToStaticMarkup(<WinBackPreviewView {...base} {...props} />);
  return div;
};

it('shows segment counts, message kinds, exact text and paisa money, with no send control', () => {
  const div = render({ preview, branchName: 'East' });
  expect(div.querySelector('h1')?.textContent).toBe('Win-back preview');
  expect(div.textContent).toContain('Champions');
  expect(div.textContent).toContain('2026-08-10');
  expect(div.textContent).toContain('Refill reminder');
  expect(div.textContent).toContain('Non-drug offer');
  expect(div.textContent).toContain('Save on personal-care essentials. Reply STOP to opt out.');
  expect(div.textContent).toContain('PKR 12345.67');
  expect(div.textContent).toContain('Page 2 of 3 · 50 per page');
  expect(div.querySelector('button')).toBeNull();
  expect(div.textContent).not.toMatch(/\bsend now\b|\bqueue\b/i);
  const hrefs = [...div.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  expect(hrefs).toContain('/pharmacy/reports?section=win-back-preview&page=1');
  expect(hrefs).toContain('/pharmacy/reports?section=win-back-preview&page=3');
});

it('explains an empty list and a missing template', () => {
  const div = render({
    preview: {
      ...preview,
      items: [],
      total: 0,
      pageCount: 1,
      page: 1,
      offerTemplateAvailable: false,
    },
    branchName: 'East',
  });
  expect(div.textContent).toContain('No customers would be contacted right now.');
  expect(div.textContent).toContain('No approved non-drug WhatsApp template');
  expect(div.querySelector('table')).toBeNull();
});

it('asks for a branch when none is selected, and shows the permission notice', () => {
  const div = render({
    notice: 'The win-back preview is unavailable with your report permissions.',
    choices: [],
  });
  expect(div.textContent).toContain(
    'The win-back preview is unavailable with your report permissions.'
  );
  expect(div.querySelector('table')).toBeNull();
});

const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  ['/usr/bin/chromium', chromium.executablePath()].find(existsSync);
it.skipIf(!executablePath)(
  'keeps the win-back preview in view with keyboard focus across Studio themes and widths',
  async () => {
    const html = renderToStaticMarkup(
      <WinBackPreviewView {...base} preview={preview} branchName="East" />
    );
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
            expect(await page.getByRole('table').isVisible()).toBe(true);
            if (process.env.REPORT_ARTIFACT_DIR && reducedMotion === 'no-preference')
              await page.screenshot({
                path: `${process.env.REPORT_ARTIFACT_DIR}/win-back-preview-${width}-${theme}.png`,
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
  90_000
);
