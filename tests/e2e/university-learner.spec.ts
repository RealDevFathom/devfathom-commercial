import AxeBuilder from '@axe-core/playwright';
import { expect, test, signInLearner } from './university-fixture';

test('learner email sign-in, bilingual admissions and student portal, sign-out everywhere', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'The test covers desktop and mobile widths.');
  test.skip(
    process.env.EMAIL_DELIVERY_MODE !== 'capture' || !process.env.EMAIL_CAPTURE_FILE,
    'Requires local email capture on the pilot server.'
  );
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await signInLearner(page, 'student-1@pilot.example.test');
  const picker = page.locator('main [role=combobox]').first();
  await picker.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  for (const route of ['apply', 'student']) {
    for (const language of ['en', 'ur']) {
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((value) => localStorage.setItem('theme', value), theme);
        await page.goto('/' + route + '?lang=' + language, { waitUntil: 'domcontentloaded' });
        await page.locator('main button[type="submit"]:enabled').first().waitFor();
        await expect(page.locator('main h1')).toHaveCount(1);
        await expect(page.locator('input[name="email"]')).toHaveCount(0);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.locator('main')).toHaveAttribute(
          'dir',
          language === 'ur' ? 'rtl' : 'ltr'
        );
        await expect(page.locator('main nav a[aria-current=page]')).toHaveAttribute(
          'href',
          '/' + route + '?lang=' + language
        );
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          await page.emulateMedia({ reducedMotion, colorScheme: theme });
          for (const width of [375, 768, 1024, 1440]) {
            await page.setViewportSize({ width, height: 1000 });
            await expect
              .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
              .toBeLessThanOrEqual(width);
            if (reducedMotion === 'no-preference' && (width === 375 || width === 1440))
              await page.screenshot({
                path: info.outputPath([route, language, theme, width].join('-') + '.png'),
                fullPage: true,
                animations: 'disabled',
              });
          }
        }
        const findings = await new AxeBuilder({ page })
          .include('main')
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        expect(
          findings.violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)])
        ).toEqual([]);
      }
    }
  }
  await page.goto('/apply');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Sign out on every device' }).click();
  await expect(page.locator('input[name="email"]')).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});
