/** Run after university-demo.ts on a disposable local instance. */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import AxeBuilder from '@axe-core/playwright';

const base = 'http://pilot.localhost:' + (Number(process.env.PORT) || 3000);
const out = 'test-results/university';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const context = await browser.newContext();
const page = await context.newPage();
page.setDefaultTimeout(90000);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(msg.text().slice(0, 200));
});
try {
  await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
  await page.locator('input[name="email"]').fill('university-admin@pilot.example.test');
  await page.locator('input[name="password"]').fill(process.env.UNIVERSITY_DEMO_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname === '/university', { timeout: 180000 });
  for (const key of [
    '',
    'scopes',
    'admissions',
    'academics',
    'finance',
    'student-support',
    'research',
    'community',
    'services',
    'reporting',
    'retention',
    'integrations',
    'imports',
  ]) {
    if (key) await page.goto(base + '/university/' + key, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('load');
    if (key) await page.locator('#operations').waitFor({ state: 'attached' });
    await page.locator('h1').first().waitFor();
    assert.equal(await page.locator('h1').count(), 1);
    const heading = await page.locator('h1').textContent();
    console.log(key || 'dashboard', heading);
    assert.doesNotMatch(heading, /error|not found|wrong|unavailable/i);

    await page.keyboard.press('Tab');
    await page.keyboard.press('Escape');
    await page.locator('h1').click();
    for (const width of [375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark']) {
        for (const motion of ['no-preference', 'reduce']) {
          await page.emulateMedia({ colorScheme: theme, reducedMotion: motion });
          await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
          await page.evaluate(
            () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
          );
          const size = await page.evaluate(() => [
            document.documentElement.scrollWidth,
            document.body.scrollWidth,
          ]);
          if (Math.max(...size) > width) errors.push([key, width, theme, motion, 'overflow', size]);
        }
        if ((width === 375 && theme === 'dark') || (width === 1440 && theme === 'light')) {
          await page.screenshot({
            path: out + '/' + (key || 'dashboard') + '-' + width + '.png',
            animations: 'disabled',
          });
        }
      }
    }
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    for (const v of result.violations)
      errors.push([key, v.id, v.nodes.map((n) => n.target).slice(0, 3)]);
  }
  await page.goto(base + '/university/academics?queue=ENROLLED');
  await page.getByRole('link', { name: 'Next', exact: true }).click();
  await page.getByText('Page 2', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Open', exact: true }).first().click();
  await page.getByRole('heading', { name: 'Record actions' }).waitFor();
  await page.goto(base + '/university/admissions?task=create-campus#operations');
  await page.locator('#create-campus-name').fill('QA campus');
  await page
    .locator('button[type=submit]')
    .filter({ hasText: 'Register campus recognition' })
    .click();
  assert.equal(await page.locator('#create-campus-name').inputValue(), 'QA campus');
  assert.deepEqual(errors, []);
  console.log('University browser matrix passed.');
} finally {
  console.log('Browser findings', JSON.stringify(errors).slice(0, 3000));
  await browser.close();
}
