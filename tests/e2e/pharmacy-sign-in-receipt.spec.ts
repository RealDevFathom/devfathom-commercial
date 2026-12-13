import { expect, test } from '@playwright/test';

for (const height of [360, 400]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`pharmacy sign-in receipt stays inside its panel at 1024×${height} in ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1024, height });
      await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
      await page.goto('/login?vertical=pharmacy');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.evaluate(() => document.fonts.ready);

      const hero = page.getByRole('complementary', { name: 'DevFathom for pharmacies' });
      const receipt = hero.getByText('Receipt 0418', { exact: true });
      const caption = hero.getByText('Sample data', { exact: true });
      await expect(receipt).toBeVisible();
      await expect(caption).toBeVisible();

      const panel = (await hero.boundingBox())!;
      const sample = (await caption.locator('..').boundingBox())!;
      expect(sample.y).toBeGreaterThanOrEqual(panel.y);
      expect(sample.y + sample.height).toBeLessThanOrEqual(panel.y + panel.height);
      await expect(caption).toBeInViewport({ ratio: 1 });
    });
  }
}
