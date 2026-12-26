import { test, expect, signInStaff } from './university-fixture';

test('the University administrator sees the licensed offices and the assigned finance team', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Uses the integrated pilot.');
  await signInStaff(page, 'university-admin@pilot.example.test');
  await expect(page.locator('h1')).toHaveText('University offices');
  const staffing = page.getByRole('link', {
    name: /Assign an institution-wide bursar and finance approver/,
  });
  await expect(staffing).toHaveAttribute('href', '/university/scopes');
  await expect(staffing).toContainText(/complete/i);
  await staffing.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('university-admin.png'), animations: 'disabled' });
  const offices = [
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
  ];
  for (const key of offices) {
    await expect(page.locator('a[href="/university/' + key + '"]').first()).toBeVisible();
  }
});

test('an instructor has access to teaching but cannot open student finance', async ({
  page,
}, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Uses the integrated pilot.');
  await signInStaff(page, 'university-instructor@pilot.example.test');
  await expect(page.locator('a[href="/university/academics"]').first()).toBeVisible();
  await expect(page.locator('a[href="/university/finance"]')).toHaveCount(0);
  await page.goto('/university/finance');
  await expect(page.locator('h1')).toHaveText('Page not found');
  await expect(page.locator('#operations')).toHaveCount(0);
});

for (const role of ['bursar', 'finance-approver']) {
  test('separates student finance and teaching for the ' + role, async ({ page }, info) => {
    test.skip(info.project.name !== 'chromium-desktop', 'Uses the integrated pilot.');
    await signInStaff(page, 'university-' + role + '@pilot.example.test');
    await expect(page.locator('a[href="/university/finance"]').first()).toBeVisible();
    await page.goto('/university/finance');
    await expect(page.locator('h1')).toHaveText('Student finance');
    const operations = page.locator('#operations');
    await expect(operations).toBeVisible();
    const allowed = role === 'bursar' ? 'Issue a fee challan' : 'Set collection account';
    const excluded = role === 'bursar' ? 'Set collection account' : 'Issue a fee challan';
    await expect(operations).toContainText(allowed);
    await expect(operations).not.toContainText(excluded);
    await operations.getByRole('link', { name: allowed, exact: true }).click();
    const action = role === 'bursar' ? 'issue-challan' : 'collection-account';
    const form = page.locator('#operation-' + action);
    await expect(form).toBeVisible();
    await form.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(role + '.png'), animations: 'disabled' });
    await page.goto('/university/academics/sections/course?section=CS101');
    await expect(page.locator('h1')).toHaveText('Page not found');
    await expect(page.locator('[name=feedback]')).toHaveCount(0);
  });
}
