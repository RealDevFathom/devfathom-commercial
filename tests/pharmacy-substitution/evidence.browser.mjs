// Run with node --test tests/pharmacy-substitution/evidence.browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { chromium } from 'playwright';

test('evidence belongs to the selected bill and line', async (t) => {
  const bundle = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import Page from './src/app/(app)/pharmacy/substitution/page';
        createRoot(document.getElementById('root')).render(<Page />);`,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    jsx: 'automatic',
    alias: { '@/lib/trpc': path.resolve('tests/pharmacy-substitution/workspace-fixture.ts') },
    bundle: true,
    write: false,
  });
  const cssPath = path.resolve('src/app/globals.css');
  const css = await postcss([tailwind()]).process(await readFile(cssPath, 'utf8'), {
    from: cssPath,
  });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  t.after(() => browser.close());

  for (const width of [375, 768, 1024, 1440]) {
    for (const theme of ['light', 'dark']) {
      for (const reducedMotion of ['reduce', 'no-preference']) {
        await t.test(`${width}px ${theme} ${reducedMotion}`, async () => {
          const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion });
          try {
            const errors = [];
            const writes = [];
            page.on('pageerror', (error) => errors.push(error.message));
            page.on('console', (msg) => {
              if (msg.type() === 'error') errors.push(msg.text());
            });
            await page.exposeFunction('recordSyntheticWrite', (input) => writes.push(input));
            await page.setContent(
              `<html data-theme="${theme}"><body><main id="root"></main></body></html>`
            );
            await page.addStyleTag({ content: css.css });
            await page.evaluate(() =>
              window.addEventListener('synthetic-substitution', (e) =>
                window.recordSyntheticWrite(e.detail)
              )
            );
            await page.addScriptTag({ content: bundle.outputFiles[0].text });
            const select = page.getByRole('combobox', { name: 'Prescription line' });
            const replacement = page.getByRole('combobox', { name: 'Supplied presentation' });
            const basis = page.getByLabel('Equivalence basis');
            const rule = page.getByLabel('Governing rule reference');
            const notes = page.getByLabel('Patient communication', { exact: true });
            const ack = page.getByRole('checkbox');
            const save = page.getByRole('button', { name: 'Record substitution' });

            async function chooseLine(index) {
              await select.click();
              await page
                .getByRole('option')
                .filter({ hasText: 'Synthetic medicine' })
                .nth(index)
                .click();
            }
            async function enterEvidence(conversation = 'Synthetic conversation') {
              await replacement.click();
              await page.getByRole('option', { name: 'Alternate tablet' }).click();
              await basis.fill('Synthetic equivalence basis');
              await rule.fill('Synthetic rule');
              await notes.fill(conversation);
              await ack.check();
            }
            async function assertEmpty() {
              assert.equal(await notes.inputValue(), '');
              assert.equal(await basis.inputValue(), '');
              assert.equal(await rule.inputValue(), '');
              assert.equal(
                await page.locator('select[name="suppliedPresentationId"]').inputValue(),
                ''
              );
              assert.equal(await ack.isChecked(), false);
              assert.equal(await save.isDisabled(), true);
              await rule.press('Enter');
              assert.equal(writes.length, 1);
            }
            await chooseLine(0);
            await page
              .getByRole('form', { name: 'North · Receipt 417 · Line 1 · Synthetic medicine' })
              .waitFor();
            await enterEvidence();
            await save.click();
            await page.getByText('Substitution evidence recorded.').waitFor();
            assert.equal(writes[0].saleLineId, 'line-a1');
            await chooseLine(1);
            await assertEmpty();
            await page
              .getByText('North · Receipt 418 · Line 1 · Synthetic medicine', { exact: true })
              .filter({ visible: true })
              .first()
              .waitFor();
            await enterEvidence();
            await chooseLine(2);
            await assertEmpty();
            await page
              .getByText('North · Receipt 418 · Line 2 · Synthetic medicine', { exact: true })
              .filter({ visible: true })
              .first()
              .waitFor();
            await page
              .getByRole('form', { name: 'North · Receipt 418 · Line 2 · Synthetic medicine' })
              .waitFor();
            await enterEvidence('New synthetic conversation');
            await save.click();
            await page.getByText('Substitution evidence recorded.').waitFor();
            assert.equal(writes.length, 2);
            assert.deepEqual(writes[1], {
              saleId: 'bill-b',
              saleLineId: 'line-b2',
              prescriptionLineId: 'rx-line-b2',
              prescribedPresentationId: 'original',
              evidenceReviewItemId: 'review-line-b2',
              acknowledged: true,
              suppliedPresentationId: 'alternate',
              equivalenceBasis: 'Synthetic equivalence basis',
              patientCommunication: 'New synthetic conversation',
              jurisdictionRuleRef: 'Synthetic rule',
            });
            await select.focus();
            await select.press('ArrowDown');
            await page.getByRole('listbox').waitFor();
            await page.keyboard.press('Escape');
            assert.equal(await select.evaluate((el) => document.activeElement === el), true);
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              true
            );
            assert.deepEqual(errors, []);
          } finally {
            await page.close();
          }
        });
      }
    }
  }
});
