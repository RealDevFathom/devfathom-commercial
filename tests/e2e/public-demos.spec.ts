import { expect, test, type Page } from '@playwright/test';

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true });
}

async function openDemo(page: Page, vertical: string) {
  // These samples must work without session reads, tenant APIs, sales-demo
  // seats or mutations. Ignore only the Next.js development server's traffic.
  const unexpected: string[] = [];
  await page.route('**/*', async (route) => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname.startsWith('/_next/') || pathname.startsWith('/__nextjs')) {
      return route.continue();
    }
    if (
      !['GET', 'HEAD'].includes(method) ||
      pathname.startsWith('/api/') ||
      pathname.startsWith('/demo/restaurants/')
    ) {
      unexpected.push(`${method} ${pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  await page.goto('/demo');
  await page.locator(`a[href="/demo/${vertical}"]`).click();
  await page.waitForURL(`/demo/${vertical}`);
  await page.getByRole('link', { name: 'Practice', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Demo steps' })).toBeVisible();

  return async () => {
    await page.getByRole('link', { name: 'Try another demo' }).click();
    await page.waitForURL('/demo');
    await expect(page.getByRole('heading', { level: 1, name: 'Choose a workspace' })).toBeVisible();
    expect(unexpected).toEqual([]);
  };
}

test('agency tour keeps the selected designer and bills only the chosen work', async ({ page }) => {
  const finish = await openDemo(page, 'agency');
  const tip = page.getByRole('main').getByRole('status');
  await expect(tip).toContainText(/designers/i);
  await page.getByRole('button', { name: /Casey Shah/ }).click();
  await button(page, 'Assign task').click();
  await expect(tip).toContainText(/checklist/i);
  await button(page, 'Hide tour tips').click();
  await expect(tip).toBeHidden();

  await expect(button(page, 'Mark task done')).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Confirm the booking' }).click();
  await button(page, 'Mark task done').click();
  await page.getByRole('checkbox', { name: /Component library/ }).click();
  await button(page, 'Create draft invoice').click();
  await expect(page.getByText('Draft', { exact: true })).toBeVisible();
  await expect(page.getByText('Casey Shah', { exact: true })).toBeVisible();
  await expect(page.getByText('Component library', { exact: true })).toHaveCount(0);
  await expect(page.locator('dl').filter({ hasText: 'Total due' })).toContainText('$12,000');
  await finish();
});

test('marketing agency invoices the campaign without the social ads', async ({ page }) => {
  const finish = await openDemo(page, 'agency');
  await button(page, 'Marketing').click();
  await page.getByRole('button', { name: /Sam Patel/ }).click();
  await button(page, 'Assign task').click();
  await page.getByRole('checkbox', { name: 'Test the booking link' }).click();
  await button(page, 'Mark task done').click();
  await page.getByRole('checkbox', { name: /Social ad set/ }).click();
  await button(page, 'Create draft invoice').click();
  await expect(page.getByRole('heading', { name: 'Invoice INV-2026-018' })).toBeVisible();
  await expect(page.getByText('Sam Patel', { exact: true })).toBeVisible();
  const invoice = page.locator('dl').filter({ hasText: 'Total due' });
  await expect(invoice).toContainText('Summer email campaign');
  await expect(invoice).toContainText('$4,500');
  await expect(invoice).not.toContainText('Social ad set');
  await finish();
});

test('university charges enrolled credits only and updates challans when a seat opens', async ({
  page,
}) => {
  const finish = await openDemo(page, 'university');
  const main = page.getByRole('main');
  await page.getByRole('button', { name: /Section C/ }).click();
  await expect(button(page, 'Register section')).toBeDisabled();
  await page.getByRole('button', { name: /Section B/ }).click();
  await button(page, 'Join waitlist').click();
  await expect(main).toContainText('Waitlisted');
  await expect(main).toContainText('3 of 18');
  await button(page, 'Preview tuition').click();
  await expect(main).toContainText('PKR 36,000');
  await button(page, 'Two installments').click();
  await button(page, 'Issue challans').click();
  await expect(page.getByText('PKR 18,000', { exact: true })).toHaveCount(2);
  await expect(page.locator('a[href^="/login/register"]')).toHaveCount(0);

  await button(page, 'Schedule').click();
  await button(page, 'Open a seat').click();
  await expect(main).toContainText('6 of 18');
  await button(page, 'Preview tuition').click();
  await button(page, 'One payment').click();
  await button(page, 'Issue challan').click();
  await expect(main).toContainText('PKR 60,000');
  await finish();
});

test('restaurant requires ready dishes and enough cash before posting the sample bill', async ({
  page,
}) => {
  const finish = await openDemo(page, 'restaurant');
  await button(page, 'Remove Chicken Karahi').click();
  await expect(button(page, 'Send to kitchen')).toBeDisabled();
  await button(page, 'Add Chicken Karahi').click();
  await button(page, 'Add Plain Naan').click();
  await button(page, 'Mild').click();
  await button(page, 'Send to kitchen').click();
  await expect(page.getByText(/Half · Mild/)).toBeVisible();

  for (const dish of ['Chicken Karahi', 'Plain Naan']) {
    await button(page, `Start ${dish}`).click();
    await expect(button(page, 'Serve and bill')).toBeDisabled();
    await button(page, `Mark ready ${dish}`).click();
  }
  await button(page, 'Recall Plain Naan').click();
  await expect(button(page, 'Serve and bill')).toBeDisabled();
  await button(page, 'Mark ready Plain Naan').click();
  await button(page, 'Serve and bill').click();
  const cash = page.getByLabel(/Cash received/);
  await cash.fill('2250');
  await expect(button(page, 'Record cash payment')).toBeDisabled();
  await button(page, 'Exact cash').click();
  await expect(cash).toHaveValue('2250.40');
  await cash.fill('2500');
  await button(page, 'Record cash payment').click();
  await expect(page.getByText('Paid', { exact: true })).toBeVisible();
  await expect(page.getByText('Rs 249.60', { exact: true })).toBeVisible();
  await expect(page.getByText('Rs 26,850.40', { exact: true })).toBeVisible();
  await finish();
});

test('pharmacy excludes quarantine and traces a sale across two batches', async ({ page }) => {
  const finish = await openDemo(page, 'pharmacy');
  const search = page.getByRole('searchbox', { name: 'Search products' });
  await search.fill('unavailable');
  await expect(page.getByText(/No products found/)).toBeVisible();
  await expect(button(page, 'Check batches')).toBeDisabled();
  await search.fill('ors');
  await page.getByRole('button', { name: /ORS/ }).click();
  await button(page, 'Increase quantity').click();
  await button(page, 'Check batches').click();
  await button(page, 'Increase quantity').click();
  const batch = (id: string) => page.getByRole('listitem').filter({ hasText: `Batch 12S${id}` });
  await expect(batch('101')).toContainText('Quarantined');
  await expect(batch('118')).toContainText('Pick 2');
  await expect(batch('122')).toContainText('Pick 1');

  await button(page, 'Take payment').click();
  const cash = page.getByLabel(/Cash received/);
  await cash.fill('89.99');
  await expect(button(page, 'Complete sale')).toBeDisabled();
  await cash.fill('100');
  await button(page, 'Complete sale').click();
  await expect(page.getByText('PKR 10.00', { exact: true })).toBeVisible();
  await expect(page.getByText('7 of 10 saleable')).toBeVisible();
  await expect(batch('101')).toHaveCount(0);
  await expect(batch('118')).toContainText('2 sachets');
  await expect(batch('122')).toContainText('1 sachet');
  await finish();
});

test('hospitality preserves work on Escape and updates availability on reinspection', async ({
  page,
}) => {
  const finish = await openDemo(page, 'hotel');
  await page.getByRole('button', { name: /Room 202/ }).click();
  await button(page, 'Release block').click();
  const reason = page.getByLabel('Reason for status change');
  await reason.fill('  ');
  await expect(button(page, 'Mark clean')).toBeDisabled();
  await reason.fill('Changed the towels');
  const restart = button(page, 'Restart demo');
  await restart.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(restart).toBeFocused();
  await expect(reason).toHaveValue('Changed the towels');

  await button(page, 'Mark clean').click();
  await expect(page.getByText('Changed the towels')).toBeVisible();
  await button(page, 'Return for cleaning').click();
  await button(page, 'Record inspection').click();
  await expect(page.getByText('2 of 4', { exact: true })).toBeVisible();
  await button(page, 'Previous step').click();
  await button(page, 'Pass inspection').click();
  await button(page, 'Record inspection').click();
  await expect(page.getByText('3 of 4', { exact: true })).toBeVisible();

  await restart.click();
  await dialog.getByRole('button', { name: 'Restart demo' }).click();
  await expect(page.getByRole('button', { name: /Room 204/, pressed: true })).toBeVisible();
  await expect(button(page, 'Previous step')).toHaveCount(0);
  await button(page, 'Release block').click();
  await button(page, 'Mark clean').click();
  await button(page, 'Record inspection').click();
  await finish();
});

test('library filters, explains every step and advances into the next tutorial', async ({
  page,
}) => {
  const api: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) api.push(request.url());
  });
  await page.goto('/demo');
  await page.getByRole('link', { name: 'Pharmacy', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agency' })).toHaveCount(0);
  await page.getByRole('link', { name: /Start Pharmacy tour/ }).click();
  await expect(page.getByText(/Confirm the branch/)).toBeVisible();
  await expect(page.getByRole('main').getByRole('img')).toHaveJSProperty('naturalWidth', 1440);
  await page.getByRole('button', { name: /Continue — Check the opening float/ }).click();
  await expect(page.getByRole('heading', { name: 'Start the shift' })).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(button(page, 'Back')).toBeDisabled();
  await button(page, 'All steps').click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Start the shift/ })
    .click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await button(page, 'Next').click();
  await expect(page.getByRole('heading', { name: 'The counter is ready' })).toBeVisible();
  await page.getByRole('link', { name: 'Next tutorial' }).click();
  await expect(page.getByRole('heading', { name: 'Search by brand' })).toBeVisible();
  expect(api).toEqual([]);
});

test('captioned video supports seeking, download and switching to the guided screen', async ({
  page,
}) => {
  await page.goto('/demo?workspace=agency');
  await page.getByRole('link', { name: /Watch Track a marketing campaign/ }).click();
  const movie = page.locator('video');
  await expect(movie).toHaveJSProperty('videoWidth', 1440);
  await expect(movie.locator('track')).toHaveAttribute('src', /campaign\/tutorial.vtt$/);
  await movie.evaluate((el: HTMLVideoElement) => el.pause());
  await button(page, 'Next').click();
  await expect
    .poll(() => movie.evaluate((el: HTMLVideoElement) => el.currentTime))
    .toBeGreaterThan(0);
  await expect(page.getByRole('link', { name: 'Download video' })).toHaveAttribute(
    'download',
    'agency-campaign.mp4'
  );
  await page.getByRole('link', { name: 'Tour', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Find the client' })).toBeVisible();
  await button(page, 'Full screen').click();
  await expect(page.getByRole('banner')).toBeHidden();
  await button(page, 'Exit full screen').click();
  await expect(page.getByRole('banner')).toBeVisible();
});

test('Ask Fathom examples play, pause and demonstrate approvals without a request', async ({
  page,
}) => {
  const api: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) api.push(request.url());
  });
  await page.goto('/demo');
  await page.getByRole('link', { name: 'Ask Fathom', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'University', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: /^Turn a delay into an assigned task/ }).click();
  await expect(page.getByRole('heading', { name: 'Find the late milestone' })).toBeVisible();
  await button(page, 'Play walkthrough').click();
  await expect(page.getByRole('heading', { name: 'Check who can help' })).toBeVisible({
    timeout: 12000,
  });
  await button(page, 'Pause walkthrough').click();
  await button(page, 'Next').click();
  await button(page, 'Next').click();
  await expect(page.getByRole('heading', { name: 'Review the proposed task' })).toBeVisible();
  await page.getByRole('button', { name: /Continue — Review the proposed task/ }).click();
  await expect(page.getByRole('heading', { name: 'The review has an owner' })).toBeVisible();
  expect(api).toEqual([]);
});

test('cash check catches offsetting counts, handles invalid entries and recomputes the report', async ({
  page,
}) => {
  await page.goto('/demo?workspace=reports');
  await expect(page.getByRole('link', { name: /^Preview bank receipts/ })).toBeVisible();
  await page.getByRole('link', { name: 'Try a cash check' }).click();
  await button(page, 'Check both drawers').click();
  await expect(page.getByText('PKR 0.00', { exact: true })).toBeVisible();
  await expect(page.getByText(/Drawer Counter 1 was short/)).toBeVisible();
  await expect(page.getByText(/Drawer Counter 2 was over/)).toBeVisible();
  const count = page.getByLabel(/Counter 1 · Counted cash/);
  await count.fill('-1');
  await expect(count).toHaveAttribute('aria-invalid', 'true');
  await expect(button(page, 'Check both drawers')).toBeDisabled();
  await expect(page.getByText('PKR 0.00', { exact: true })).toHaveCount(0);
  await count.fill('38000');
  await button(page, 'Check both drawers').click();
  await expect(page.getByText('PKR 1,100.00', { exact: true })).toBeVisible();
  await button(page, 'Review signed recount').click();
  await button(page, 'Check verified amounts').click();
  await expect(page.getByText('Reconciled', { exact: true })).toBeVisible();
  await expect(page.getByText(/Both drawers match/)).toBeVisible();
  await button(page, 'Reset example').click();
  await expect(count).toHaveValue('36900');
});
