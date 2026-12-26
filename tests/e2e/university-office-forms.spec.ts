import AxeBuilder from '@axe-core/playwright';
import { test, expect, signInStaff } from './university-fixture';

test('an invalid fee leaves the visible student and fee aligned with the submitted values', async ({
  page,
}) => {
  await signInStaff(page, 'university-bursar@pilot.example.test');
  await page.goto('/university/finance?task=issue-challan#operations');
  const form = page.locator('#operation-issue-challan form');
  await form.locator('[type=search]').fill('Sample student 27');
  const student = form.getByRole('combobox').first();
  await expect(form.locator('[name=personId]')).toContainText('Sample student 27', {
    timeout: 30_000,
  });
  await student.click();
  await page.getByRole('option', { name: /Sample student 27/ }).click();
  const fee = form.getByRole('combobox').last();
  await fee.click();
  await page.getByRole('option', { name: 'Exam', exact: true }).click();
  const amount = form.locator('[name=amount]');
  await amount.fill('1200.254');
  await form.locator('[name=reference]').fill('QA-INVALID-PRECISION');
  await form.locator('[name=commencementDate]').fill('2026-12-20');
  await form.locator('[name=dueDate]').fill('2026-12-30');
  const selection = () =>
    form.evaluate((element) => {
      const data = new FormData(element as HTMLFormElement);
      return [data.get('personId'), data.get('feeHead')];
    });
  const before = await selection();
  expect(before[0]).toBeTruthy();
  expect(before[1]).toBe('EXAM');
  await form.locator('button[type=submit]').click();
  await expect(amount).toHaveAttribute('aria-invalid', 'true', { timeout: 30_000 });
  await expect(amount).toHaveAccessibleDescription(/two decimal places/);
  await expect(amount).toBeFocused();
  await expect(student).toContainText('Sample student 27');
  await expect(fee).toContainText('Exam');
  expect(await selection()).toEqual(before);
  await amount.fill('1200.25');
  await expect(amount).not.toHaveAttribute('aria-invalid', 'true');
  expect(await selection()).toEqual(before);
  await form.locator('[type=search]').fill('Sample student 26');
  expect((await selection())[0]).toBeFalsy();
});

test('office actions fit small viewports, with accessible targets and field errors', async ({
  page,
}, info) => {
  await signInStaff(page, 'university-admin@pilot.example.test');
  for (const [office, task] of [
    ['admissions', 'create-intake'],
    ['community', 'cancel-dining'],
    ['research', 'verify-award'],
    ['research', 'record-hec'],
    ['admissions', 'create-campus'],
    ['finance', 'preview-statement'],
    ['finance', 'statement'],
  ]) {
    await page.goto('/university/' + office + '?task=' + task + '#operations');
    const form = page.locator('#operation-' + task + ' form');
    await form.waitFor();
    if (task === 'create-campus') {
      await form.locator('[name=name]').fill('North Campus');
      const recognition = form.locator('[name=recognition]');
      await recognition.fill('    ');
      await form.locator('button[type=submit]').click();
      await expect(recognition).toHaveAccessibleDescription(/recognition reference/, {
        timeout: 30_000,
      });
      await expect(recognition).toBeFocused();
      await expect(form.locator('[name=name]')).toHaveValue('North Campus');
    }
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          await page.emulateMedia({ reducedMotion });
          await expect(form.locator('button[type=submit]')).toBeVisible();
          const bounds = await form.evaluate((el) => {
            const main = document.querySelector('main')!;
            const controls = [...el.querySelectorAll('input,select,textarea,button')]
              .map((c) => c.getBoundingClientRect())
              .filter((r) => r.width > 2);
            return {
              overflow: main.scrollWidth - main.clientWidth,
              outside: controls.filter((r) => r.left < 0 || r.right > window.innerWidth).length,
              submitHeight: el.querySelector('button[type=submit]')!.getBoundingClientRect().height,
            };
          });
          expect(bounds.overflow, task + ' at ' + width).toBeLessThanOrEqual(0);
          expect(bounds.outside).toBe(0);
          expect(bounds.submitHeight).toBeGreaterThanOrEqual(44);
          if (office === 'finance') {
            const upload = form.getByLabel('Load a CSV file');
            await expect(upload).toBeVisible();
            expect((await upload.boundingBox())!.height).toBeGreaterThanOrEqual(44);
          }
        }
        if (width === 375 || width === 1440) {
          // The staff shell scrolls inside main. Capture the viewport at the
          // action so a tall form cannot be clipped by its scroll container.
          await form.locator('button[type=submit]').scrollIntoViewIfNeeded();
          await page.screenshot({
            path: info.outputPath(task + '-' + width + '-' + theme + '.png'),
            animations: 'disabled',
          });
          const audit = await new AxeBuilder({ page })
            .include('#operations')
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
            .analyze();
          expect(audit.violations.map((v) => [v.id, v.nodes[0].target])).toEqual([]);
        }
      }
    }
  }
});
