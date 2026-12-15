import { expect, type Page } from '@playwright/test';

// Shared-host login may include a workspace chooser. Verify a real session before
// opening the protected screen, independent of the actor's dashboard layout.
export async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required.');
  await page.goto('/login?callbackUrl=%2Fdashboard');
  const field = page.getByLabel('Password', { exact: true });
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(field).toHaveAttribute('type', 'text', { timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  const sessionStarted = async () =>
    (await page.context().cookies()).some(({ name }) =>
      /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/.test(name)
    );
  await expect
    .poll(async () => (await chooser.isVisible()) || (await sessionStarted()), { timeout: 60_000 })
    .toBe(true);
  if (await chooser.isVisible()) await chooser.click();
  await expect.poll(sessionStarted, { timeout: 60_000 }).toBe(true);
}
