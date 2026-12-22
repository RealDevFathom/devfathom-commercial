import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { expect } from 'vitest';

/** Real report markup + the current Studio shell geometry, with no tenant connection.
 * Requires Chromium (Playwright install or /usr/bin/chromium) and Poppler pdftotext.
 * Callers skip it (with a stated reason) when either tool is absent. */
export async function verifyReportPrint(markup: string) {
  const shell = readFileSync('src/components/layout/app-shell.tsx', 'utf8');
  const viewport = 'studio-viewport h-dvh overflow-hidden';
  const frame = 'studio-shell flex h-full min-w-0 flex-1 flex-col overflow-hidden';
  const canvas = 'studio-canvas relative min-h-0 flex-1 scroll-pt-24';
  for (const classes of [viewport, frame, canvas]) expect(shell).toContain(classes);
  expect(shell).toContain("counterPos ? 'overflow-hidden' : 'overflow-y-auto'");
  const css = await postcss([tailwind()]).process(readFileSync('src/app/globals.css', 'utf8'), {
    from: 'src/app/globals.css',
  });
  const browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
      ['/usr/bin/chromium', '/opt/pw-browsers/chromium'].find((path) => existsSync(path)),
    args: ['--no-sandbox'],
  });
  try {
    const artifactDir = process.env.REPORT_ARTIFACT_DIR ?? 'playwright-artifacts/dev-61';
    mkdirSync(artifactDir, { recursive: true });
    for (const width of [375, 768, 1024, 1440]) {
      for (const theme of ['light', 'dark']) {
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion });
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          await page.setContent(`<!doctype html><html data-theme="${theme}"><head><style>${css.css}</style></head><body>
            <div class="${viewport}"><div class="${frame}">
              <header class="h-20 shrink-0">Synthetic workspace navigation</header>
              <main class="${canvas} overflow-y-auto"><div class="studio-stage mx-auto w-full min-h-full max-w-[1540px] px-4 py-4 sm:px-6 sm:py-6 xl:px-8 xl:pb-8">${markup}</div></main>
            </div></div></body></html>`);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
          ).toBe(true);
          expect(
            await page.locator('main').evaluate((el) => el.scrollHeight > el.clientHeight)
          ).toBe(true);
          const print = page.getByRole('button', { name: 'Print / Save as PDF' });
          await print.focus();
          await print.evaluate(async (button) => {
            await Promise.all(button.getAnimations().map((animation) => animation.finished));
          });
          expect(await print.evaluate((el) => document.activeElement === el)).toBe(true);
          if (reducedMotion === 'no-preference') {
            await page.screenshot({ path: `${artifactDir}/${width}-${theme}.png` });
          }
          await page.emulateMedia({ media: 'print' });
          expect(
            await page.locator('[data-report-print]').evaluate((el) => ({
              color: getComputedStyle(el).color,
              background: getComputedStyle(el).backgroundColor,
            }))
          ).toEqual({ color: 'rgb(0, 0, 0)', background: 'rgb(255, 255, 255)' });
          const pdf = await page.pdf({
            format: 'A4',
            path: `${artifactDir}/${width}-${theme}-${reducedMotion}.pdf`,
          });
          const extracted = spawnSync('pdftotext', ['-layout', '-', '-'], {
            input: pdf,
            encoding: 'utf8',
          });
          expect(extracted.error).toBeUndefined();
          expect(extracted.status).toBe(0);
          const text = extracted.stdout;
          expect(text).toContain('Selected period at a glance');
          expect(text).toContain('PKR 100.00');
          expect(text).toContain('Digest history');
          expect(text).toContain('No digests captured yet.');
          expect(text).not.toContain('Synthetic workspace navigation');
          expect(text).not.toContain('Print / Save as PDF');
          const pages = text.split('\f').map((part) => part.replace(/\s+/g, ' ').trim());
          expect(pages.filter(Boolean).length).toBeGreaterThan(1);
          const review = pages.filter((part) => part.includes('Anomaly review signals'));
          expect(review).toHaveLength(1);
          const firstSignal = [
            'A human opens and reviews the source records.',
            'cash variance',
            'The close count differs from expected cash.',
            'Expected cash: PKR 100.00',
            'Counted cash: PKR 80.00',
            'Cash difference: PKR -20.00',
          ];
          const missing = firstSignal.filter((detail) => !review[0].includes(detail));
          expect.soft(missing, 'First signal must print with its review heading').toEqual([]);
          expect(text).toContain('discount override');
          const scope = 'Scope · Branch: Main · Staff ID: cashier_1';
          const documentText = pages.join(' ');
          const rawKeys = /\b(?:branchId|userId|medicineId|batchId|supplierId|packLevelId)\b/g;
          const labels = {
            withHeading: review[0].includes(scope),
            count: documentText.split(scope).length - 1,
            rawKeys: documentText.match(rawKeys) ?? [],
          };
          const message = 'Anomaly scope must print readable branch and staff labels';
          expect.soft(labels, message).toEqual({ withHeading: true, count: 2, rawKeys: [] });
          // Verify printable boxes fit the page width as well as surviving vertically.
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
          ).toBe(true);
          expect(errors).toEqual([]);
          await page.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
}
