// Run against the disposable pilot seed only. The learner test requires the
// same EMAIL_DELIVERY_MODE=capture and EMAIL_CAPTURE_FILE as the local server.
import { test as base, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export { expect };
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

export const test = base.extend<{ pilot: void }>({
  video: 'off',
  trace: 'off',
  ...(executablePath ? { launchOptions: { executablePath } } : {}),
  pilot: [
    async ({ baseURL }, use, info) => {
      info.skip(
        !/^http:\/\/pilot\.localhost(:\d+)?$/.test(baseURL ?? '') ||
          !process.env.UNIVERSITY_DEMO_PASSWORD,
        'Requires the local synthetic university pilot.'
      );
      info.setTimeout(300_000);
      await use();
    },
    { auto: true },
  ],
});

export async function signInStaff(page: Page, email: string) {
  if (!email.endsWith('@pilot.example.test')) throw new Error('Expected a synthetic pilot address');
  await page.goto('/login?callbackUrl=%2Funiversity', { waitUntil: 'domcontentloaded' });
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(process.env.UNIVERSITY_DEMO_PASSWORD!);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname.startsWith('/university'));
  await page.locator('h1').first().waitFor();
}

export async function signInLearner(page: Page, email: string) {
  if (!email.endsWith('@pilot.example.test')) throw new Error('Expected a synthetic pilot address');
  const capture = process.env.EMAIL_CAPTURE_FILE;
  if (!capture || !isAbsolute(capture) || process.env.EMAIL_DELIVERY_MODE !== 'capture')
    throw new Error('Configure local email capture before running the learner suite.');
  await page.goto('/apply', { waitUntil: 'domcontentloaded' });
  await page.locator('input[name="email"]').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await page.locator('input[name="code"]').waitFor();
  const records = (await readFile(capture, 'utf8')).split('\n');
  const code = records
    .findLast((record) => record.includes('"email":"' + email + '"'))
    ?.match(/sign-in code is (\d{8})/i)?.[1];
  if (!code) throw new Error('No sign-in code captured for the synthetic learner.');
  await page.locator('input[name="code"]').fill(code);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
  await expect(page.locator('main h1')).toHaveCount(1);
}
