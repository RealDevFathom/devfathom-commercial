import AxeBuilder from '@axe-core/playwright';
import { test, expect, signInStaff } from './university-fixture';

// Uses the local university-demo.ts tenant. The only write toggles a sample
// student's attendance and verifies that the saved value survives a reload.
test('assigned instructor reviews their registers and saves attendance', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text().slice(0, 240));
  });
  await signInStaff(page, 'university-instructor@pilot.example.test');
  const path = '/university/academics/sections';
  for (const tab of ['attendance', 'scores', 'grades']) {
    await page.goto(path + '?section=CS101&sheet=' + tab, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Teaching workspace' })).toBeVisible({
      timeout: 90000,
    });
    const picker = page
      .getByRole('combobox', { name: 'Section', exact: true })
      .and(page.locator('button'));
    await expect(picker).toBeVisible({ timeout: 90000 });
    await expect(
      page.getByRole('navigation', { name: 'Teaching registers' }).locator('a[aria-current=page]')
    ).toHaveCount(1);
    if (tab === 'scores') await expect(page.getByText(/Assessments account for/)).toBeVisible();
    else await expect(page.getByText(/^Sample student \d+$/).first()).toBeVisible();
    for (const width of [375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark']) {
        for (const reducedMotion of ['no-preference', 'reduce'] as const) {
          await page.emulateMedia({ reducedMotion });
          await page.evaluate(
            (theme) => document.documentElement.setAttribute('data-theme', theme),
            theme
          );
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
              )
          );
          expect(
            await page.evaluate(() =>
              Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
            ),
            [tab, width, theme, reducedMotion].join(' ')
          ).toBeLessThanOrEqual(width);
        }
        if ((width === 375 && theme === 'dark') || (width === 1440 && theme === 'light'))
          await page.screenshot({
            path: testInfo.outputPath(tab + '-' + width + '.png'),
            animations: 'disabled',
          });
      }
    }
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(result.violations.map((v) => [v.id, v.nodes.slice(0, 2).map((n) => n.target)])).toEqual(
      []
    );
  }
  await page.goto(path + '?section=CS102');
  await expect(page.getByText('There are no enrolled students in this section.')).toBeVisible({
    timeout: 60000,
  });
  await page.goto(path + '?section=CS101');
  const field = page
    .getByRole('combobox', { name: /Attendance for Sample student / })
    .and(page.locator('button'))
    .first();
  await expect(field).toBeVisible({ timeout: 90000 });
  const save = page.getByRole('button', { name: 'Save attendance' });
  await expect(save).toBeDisabled();
  // Create a same-document history entry so Back would replace the roster.
  const next = page.getByRole('link', { name: 'Next', exact: true });
  await next.click();
  await page.getByRole('link', { name: 'Previous', exact: true }).click();
  // The previous sheet stays visible while Next loads the requested page.
  // Wait for both history and the new roster before taking a URL snapshot.
  await expect(page).toHaveURL(/[?&]page=1(?:&|$)/, { timeout: 60_000 });
  await expect(page.getByRole('navigation', { name: 'Roster pages' })).toContainText('Page 1');
  await expect(field).toBeVisible();
  const rosterUrl = page.url();
  await field.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(field).toBeFocused();
  const value = (await field.innerText()).includes('Present') ? 'Late' : 'Present';
  await field.click();
  await page.getByRole('option', { name: value, exact: true }).click();
  await expect(save).toBeEnabled();
  for (const leave of [() => next.click(), () => page.evaluate(() => history.back())]) {
    const cancelled = page.waitForEvent('dialog').then(async (dialog) => {
      const message = dialog.message();
      await dialog.dismiss();
      expect(message).toContain('Discard unsaved register edits?');
    });
    await Promise.all([cancelled, leave()]);
    await expect(page).toHaveURL(rosterUrl);
    await expect(field).toContainText(value);
    await expect(save).toBeEnabled();
  }
  await save.click();
  await expect(page.getByText('Register saved.')).toBeVisible({ timeout: 90000 });
  await page.reload();
  await expect(field).toContainText(value, { timeout: 90000 });
  await page.getByRole('link', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Roster pages' })).toContainText('Page 2', {
    timeout: 60000,
  });
  expect(errors).toEqual([]);
});
