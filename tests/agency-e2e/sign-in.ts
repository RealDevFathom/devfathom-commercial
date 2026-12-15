import { expect, type Page } from '@playwright/test';

export async function signIn(page: Page, workspace = 'Northstar Agency E2E') {
  await page.goto('/login');
  await expect(page.locator('form')).toHaveAttribute('data-hydrated', 'true');
  await page.getByLabel('Email').fill(process.env.AGENCY_E2E_ADMIN_EMAIL!);
  await page
    .getByRole('textbox', { name: 'Password' })
    .fill(process.env.AGENCY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page.getByText('Choose a workspace', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole('button').filter({ hasText: workspace }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/, { timeout: 30_000 });
  await expect(page.getByText(workspace, { exact: true })).toBeVisible();
}
