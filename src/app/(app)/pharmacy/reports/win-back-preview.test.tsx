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

const OFFER = 'Save on personal-care essentials. Reply STOP to opt out.';
const REFILL =
  'Your refill may be due soon. Reply YES if you would like the pharmacy team to contact you.';
/** `count` listed customers; the first one is Ayesha (offer, 1,234,567 paisa), the second Bilal. */
const makeItems = (count: number, offset = 0): WinBackPreview['items'] =>
  Array.from({ length: count }, (_, index) => {
    const n = offset + index;
    const refill = n % 6 === 1;
    return {
      customerId: `c${n}`,
      displayName: n === 0 ? 'Ayesha' : n === 1 ? 'Bilal' : `Customer ${n + 1}`,
      segment: refill ? 'LOYAL' : 'AT_RISK',
      lastPurchaseDate: n === 1 ? null : '2026-08-10',
      kind: refill ? 'REFILL_DUE_UTILITY' : 'NON_DRUG_MARKETING',
      text: refill ? REFILL : OFFER,
      includesOffer: !refill,
      churnScore: 80,
      observedValueMinor: n === 0 ? 1_234_567 : 5_000,
      estimatedClvMinor: n === 0 ? 1_543_209 : 6_250,
      clvIsEstimate: true,
    } as const;
  });

// 120 would be contacted: 20 refill reminders (every sixth customer) and 100 offers.
const preview: WinBackPreview = {
  branchId: 'east',
  projectionMonths: 3,
  pageSize: 50,
  page: 1,
  pageCount: 3,
  total: 120,
  scoredCustomers: 400,
  winBackChurnScorePercent: 60,
  segmentCounts: { CHAMPION: 10, LOYAL: 20, PROMISING: 30, NEEDS_ATTENTION: 300, AT_RISK: 40 },
  offerTemplateAvailable: true,
  kindCounts: { REFILL_DUE_UTILITY: 20, NON_DRUG_MARKETING: 100 },
  items: makeItems(50),
};
const secondPage: WinBackPreview = { ...preview, page: 2, items: makeItems(50, 50) };
const lastPage: WinBackPreview = { ...preview, page: 3, items: makeItems(20, 100) };

const base = {
  // The same formatting as the Reports page: thousands separators and the organization currency.
  money: (minor: number | null) =>
    minor == null ? '—' : `PKR ${formatMinor(minor).replace(/\B(?=(\d{3})+\.)/g, ',')}`,
  backHref: '/pharmacy/reports?branch=east',
  pageHref: (page: number, months?: number) =>
    `/pharmacy/reports?section=win-back-preview&page=${page}` +
    (months === undefined ? '' : `&projectionMonths=${months}`),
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
  const div = render({ preview: secondPage, branchName: 'East' });
  expect(div.querySelector('h1')?.textContent).toBe('Win-back preview');
  expect(div.textContent).toContain('Champions');
  expect(div.textContent).toContain('2026-08-10');
  expect(div.textContent).toContain('Refill reminder');
  expect(div.textContent).toContain('Non-drug offer');
  expect(div.textContent).toContain(OFFER);
  expect(div.textContent).toContain('PKR 50.00');
  expect(div.textContent).toContain('120 in total · 20 refill reminders · 100 non-drug offers');
  expect(div.textContent).toContain('Page 2 of 3 · 50 per page');
  expect(div.querySelectorAll('table tbody tr')).toHaveLength(50);
  expect(div.querySelector('button')).toBeNull();
  expect(div.textContent).not.toMatch(/\bsend now\b|\bqueue\b/i);
  const hrefs = [...div.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  expect(hrefs).toContain('/pharmacy/reports?section=win-back-preview&page=1');
  expect(hrefs).toContain('/pharmacy/reports?section=win-back-preview&page=3');
});

it('formats money like the other Reports sections', () => {
  const div = render({ preview, branchName: 'East' });
  expect(div.textContent).toContain('PKR 12,345.67');
  expect(div.textContent).not.toContain('12345.67');
});

it('separates actual spend from the selected lifetime value estimate in cards and the table', () => {
  const div = render({ preview, branchName: 'East' });
  expect(div.textContent).toContain('Estimated customer lifetime value');
  expect(div.textContent).toContain('current monthly average');
  expect(div.textContent).toContain('Future income is not guaranteed');
  const links = [...div.querySelectorAll('nav[aria-label="Projection period"] a')];
  expect(links.map((link) => link.textContent)).toEqual([
    '1 month',
    '3 months',
    '6 months',
    '12 months',
  ]);
  expect(links.filter((link) => link.hasAttribute('aria-current'))).toEqual([links[1]]);
  expect(div.querySelector('li dl')?.textContent).toContain('Spent, 12 monthsPKR 12,345.67');
  expect(div.querySelector('li dl')?.textContent).toContain(
    'Estimated lifetime valuePKR 15,432.09'
  );
  expect(div.querySelector('thead th:last-child')?.textContent).toBe('Estimated lifetime value');
  expect(div.querySelector('tbody tr td:nth-last-child(2)')?.textContent).toBe('PKR 12,345.67');
  expect(div.querySelector('tbody tr td:last-child')?.textContent).toBe('PKR 15,432.09');
});

it('keeps an available spend visible when the estimate is unavailable', () => {
  const div = render({
    preview: {
      ...preview,
      items: [
        { ...preview.items[0]!, estimatedClvMinor: null },
        { ...preview.items[1]!, observedValueMinor: null, estimatedClvMinor: null },
      ],
    },
  });
  for (const selector of ['li dl', 'tbody tr']) {
    const [first, second] = div.querySelectorAll(selector);
    expect(first?.textContent).toContain('PKR 12,345.67');
    expect(first?.textContent).toContain('Unavailable');
    expect(second?.textContent?.match(/Unavailable/g)).toHaveLength(2);
  }
});

it('stacks each customer as a card on narrow widths with the full message text', () => {
  const div = render({ preview: lastPage, branchName: 'East' });
  const cards = div.querySelectorAll('ul.lg\\:hidden > li');
  expect(cards).toHaveLength(20);
  expect(cards[0]?.textContent).toContain('Customer 101');
  expect(cards[0]?.textContent).toContain('Non-drug offer');
  expect(cards[0]?.textContent).toContain(OFFER);
  expect(cards[0]?.textContent).toContain('2026-08-10');
  expect(div.querySelector('.hidden.lg\\:block table')).not.toBeNull();
});

it('shows the remainder and the summary on the last page', () => {
  const div = render({ preview: lastPage, branchName: 'East' });
  expect(div.querySelectorAll('table tbody tr')).toHaveLength(20);
  expect(div.textContent).toContain('120 in total · 20 refill reminders · 100 non-drug offers');
  expect(div.textContent).toContain('Page 3 of 3 · 50 per page');
  const hrefs = [...div.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  expect(hrefs).toContain('/pharmacy/reports?section=win-back-preview&page=2');
  expect(hrefs).not.toContain('/pharmacy/reports?section=win-back-preview&page=4');
  expect(div.textContent).not.toContain('Next page');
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
            // Narrow widths stack each customer as a card; wider ones keep the table.
            expect(
              await (
                width < 1024
                  ? page.getByRole('list', { name: 'Customers who would be contacted' })
                  : page.getByRole('table')
              ).isVisible()
            ).toBe(true);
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
