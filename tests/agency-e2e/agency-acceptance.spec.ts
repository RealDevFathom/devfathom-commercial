import { expect, test } from '@playwright/test';

import { AGENCY_E2E } from './agency-fixture';
import { signIn } from './sign-in';

test.describe.configure({ mode: 'serial' });

if (process.env.AGENCY_E2E !== '1') throw new Error('AGENCY_E2E=1 is required.');

test('onboarding selection and dashboard navigation retain the Agency tenant', async ({ page }) => {
  await signIn(page);
  await expect(page.getByText('Agency Gate Admin', { exact: true }).first()).toBeVisible();
  // The dashboard labels both a stat tile and its section with this text, so
  // anchor on the section heading the way the other route assertions do.
  await expect(page.getByRole('heading', { name: 'Active Projects' })).toBeVisible();
  for (const route of [
    '/dashboard',
    '/clients',
    '/projects',
    '/team',
    '/meetings',
    '/finance',
    '/team/stats',
    '/settings',
  ]) {
    await expect(page.locator(`a[href="${route}"]`).first()).toBeVisible();
  }
});

test('selecting the alternate workspace keeps its own lists after reload', async ({ page }) => {
  const alternate = 'Alternate Agency E2E';
  await signIn(page, alternate);
  for (const [path, empty, otherTenantRecord] of [
    ['/clients', 'No clients yet', 'Atlas Labs E2E'],
    ['/projects', 'No projects yet', 'Atlas Launch E2E'],
  ] as const) {
    await page.goto(path);
    const main = page.getByRole('main');
    await expect(main.getByText(empty, { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText(alternate, { exact: true })).toBeVisible();
    await expect(main.getByText(empty, { exact: true })).toBeVisible();
    await expect(main.getByText(otherTenantRecord, { exact: true })).toHaveCount(0);
  }
});

test('clients expose owned tenant data and a working search state', async ({ page }) => {
  await signIn(page);
  await page.goto('/clients');
  await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible();
  await expect(page.getByText('Atlas Labs E2E')).toBeVisible();
  await page.getByPlaceholder('Search clients...').fill('missing-owned-client');
  await expect(page.getByText('No clients found')).toBeVisible();
});

test('projects and tasks resolve the exact owned board', async ({ page }) => {
  await signIn(page);
  await page.goto('/projects');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await expect(page.getByText('Atlas Launch E2E')).toBeVisible();
  await page.goto(`/projects/${AGENCY_E2E.projectId}/board/${AGENCY_E2E.boardId}`);
  // The board renders its name in both the breadcrumb and the page heading.
  await expect(page.getByRole('heading', { name: 'Delivery Board' })).toBeVisible();
  await expect(page.getByText('Ship Agency acceptance gate', { exact: true })).toBeVisible();
});

test('team and custom roles are visible to the Agency administrator', async ({ page }) => {
  await signIn(page);
  await page.goto('/team');
  await expect(page.getByRole('heading', { name: 'Team' })).toBeVisible();
  await expect(
    page.getByRole('main').getByText('Agency Gate Admin', { exact: true })
  ).toBeVisible();
  await page.getByPlaceholder('Search by name or role...').fill('Agency Administrator');
  await expect(
    page.getByRole('main').getByText('Agency Administrator', { exact: true })
  ).toBeVisible();
  await page.goto('/organization');
  await expect(page.getByText('Custom roles', { exact: true })).toBeVisible();
  // The role name also renders as an <option> in the member role selector, so
  // assert the custom-roles list entry itself.
  await expect(page.locator('summary').getByText('Delivery Lead', { exact: true })).toBeVisible();
});

test('meetings expose only the owned scheduled meeting', async ({ page }) => {
  await signIn(page);
  await page.goto('/meetings');
  await expect(page.getByRole('heading', { name: 'Meetings' })).toBeVisible();
  await expect(page.getByText('Atlas launch review E2E', { exact: true })).toBeVisible();
});

test('Notes is licensed and a created note persists', async ({ page }) => {
  await signIn(page);
  await expect(page.locator('a[href="/notes"]').first()).toBeVisible();
  await page.goto('/notes');
  await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();

  const title = `Agency acceptance note ${Date.now()}`;
  await page.getByRole('button', { name: 'New Note' }).click();
  await expect(page).toHaveURL(/\/notes\/[^/?]+(?:\?|$)/);
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByPlaceholder('Untitled').fill(title);
  await page.locator('.ProseMirror').fill('Persisted by the Agency A7 acceptance flow.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit' })).toBeVisible();
  await expect(page.getByPlaceholder('Untitled')).toBeVisible();
  await expect(page.getByPlaceholder('Untitled')).toHaveValue(title);

  const notePath = new URL(page.url()).pathname;
  await page.reload();
  await expect(page.getByPlaceholder('Untitled')).toBeVisible();
  await expect(page.getByPlaceholder('Untitled')).toHaveValue(title);
  await expect(page.locator('.ProseMirror')).toContainText(
    'Persisted by the Agency A7 acceptance flow.'
  );

  await page.goto('/notes');
  const savedNote = page.locator(`a[href="${notePath}"]`);
  await expect(savedNote).toContainText(title);
  await savedNote.click();
  await expect(page).toHaveURL((url) => url.pathname === notePath);
  await expect(page.getByPlaceholder('Untitled')).toBeVisible();
  await expect(page.getByPlaceholder('Untitled')).toHaveValue(title);
  await expect(page.locator('.ProseMirror')).toContainText(
    'Persisted by the Agency A7 acceptance flow.'
  );
});

test('finance exposes the owned transaction and invoice surface', async ({ page }) => {
  await signIn(page);
  await page.goto('/finance');
  await expect(page.getByRole('heading', { name: 'Finance' })).toBeVisible();
  await expect(page.getByText('Atlas launch deposit E2E')).toBeVisible();
  await page.getByRole('tab', { name: 'Invoices' }).click();
  // The invoice tab lists the number in its summary and in each responsive row.
  await expect(page.getByText('AGENCY-E2E-001').first()).toBeVisible();
});

test('Insights and reports calculate from the owned Agency work state', async ({ page }) => {
  await signIn(page);
  await page.goto('/team/stats');
  await expect(page.getByRole('heading', { name: 'Team Insights' })).toBeVisible();
  // Scoped past the topbar identity so this proves the member reached the
  // insights themselves, which name them in more than one card.
  await expect(page.getByRole('main').getByText('Agency Gate Admin').first()).toBeVisible();
  await expect(page.getByText(/with active work/i)).toBeVisible();
});

test('disabled integrations are honest and Restaurant-only surfaces do not leak', async ({
  page,
}) => {
  await signIn(page);
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'API access disabled' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Webhooks disabled' })).toBeDisabled();
  await expect(page.locator('a[href^="/restaurant"]')).toHaveCount(0);

  await page.goto('/restaurant/orders');
  // A module the package does not license is denied in place with an honest
  // panel instead of a silent redirect (app-shell.tsx), so the Restaurant page
  // body is never rendered — which is what "does not leak" has to mean here.
  await expect(page.getByRole('heading', { name: 'This module is not enabled' })).toBeVisible();
  await expect(page.getByText('Northstar Agency E2E', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Restaurant/i })).toHaveCount(0);
});
