import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator } from '@playwright/test';

const invoiceNumber = 'AGENCY-E2E-001';

// Measure the text itself. The element box can fit while its text paints over a sibling.
function textBounds(locator: Locator) {
  return locator.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, right, top, bottom } = range.getBoundingClientRect();
    return { left, right, top, bottom };
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`invoice amount and status remain readable and operable in ${theme} mode`, async ({
    page,
  }, testInfo) => {
    await page.addInitScript((scheme) => localStorage.setItem('theme', scheme), theme);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/login');
    await page.getByLabel('Email').fill(process.env.AGENCY_E2E_ADMIN_EMAIL!);
    await page
      .getByRole('textbox', { name: 'Password' })
      .fill(process.env.AGENCY_E2E_ADMIN_PASSWORD!);
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.getByRole('button', { name: /Northstar Agency E2E/i }).click();
    await expect(page).toHaveURL(/\/dashboard(?:\?|$)/, { timeout: 45_000 });

    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto('/finance');
    await page.getByRole('tab', { name: 'Invoices' }).click();
    const invoices = page.getByRole('tabpanel', { name: 'Invoices' });
    const table = invoices.getByRole('table', { name: 'Invoices' });
    const row = table.getByRole('row').filter({ hasText: invoiceNumber });
    const amount = row.getByRole('cell').nth(3).locator('p');
    const visibleStatus = row.getByRole('button', { name: `Status for ${invoiceNumber}: Sent` });
    await expect(amount).toBeVisible({ timeout: 45_000 });
    await expect(amount).toHaveText(/^(?:\$|Rs )\d/);
    await expect(visibleStatus).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));

    for (const width of [375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 812 });
      for (const reducedMotion of ['no-preference', 'reduce'] as const) {
        await page.emulateMedia({ reducedMotion });
        await expect(async () => {
          const [value, cell, status] = await Promise.all([
            textBounds(amount),
            amount.boundingBox(),
            visibleStatus.boundingBox(),
          ]);
          expect(cell).not.toBeNull();
          expect(status).not.toBeNull();
          expect(value.right - value.left).toBeGreaterThan(0);
          expect(value.left).toBeGreaterThanOrEqual(cell!.x - 1);
          expect(value.right).toBeLessThanOrEqual(cell!.x + cell!.width + 1);
          expect(value.left).toBeGreaterThanOrEqual(0);
          expect(value.right).toBeLessThanOrEqual(width);
          const overlaps =
            value.right > status!.x &&
            value.left < status!.x + status!.width &&
            value.bottom > status!.y &&
            value.top < status!.y + status!.height;
          expect(overlaps).toBe(false);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth)
          ).toBeLessThanOrEqual(width);
          if (width >= 768) {
            const [amountHeading, statusHeading] = await Promise.all([
              textBounds(table.getByRole('columnheader', { name: 'Amount' })),
              textBounds(table.getByRole('columnheader', { name: 'Status' })),
            ]);
            expect(amountHeading.right).toBeLessThan(statusHeading.left);
            expect(Math.abs(amountHeading.right - value.right)).toBeLessThanOrEqual(1);
          }
        }).toPass({ timeout: 2500 });
      }
      if (width === 375) {
        await testInfo.attach(`invoice-list-${theme}-375`, {
          body: await table.screenshot(),
          contentType: 'image/png',
        });
      }
    }

    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 812 });
      const status = visibleStatus;
      await invoices.getByRole('button', { name: 'New Invoice' }).press('Tab');
      await expect(status).toBeFocused();
      await page.keyboard.press('Enter');
      const menu = page.getByRole('menu');
      await expect(menu.getByRole('menuitem', { name: 'Overdue' })).toBeVisible();
      await page.keyboard.press('ArrowDown');
      expect(await menu.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      const bounds = (await menu.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(812);
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(status).toBeFocused();
    }

    await page.setViewportSize({ width: 375, height: 812 });
    const newInvoice = invoices.getByRole('button', { name: 'New Invoice' });
    await newInvoice.press('Enter');
    await expect(invoices.getByRole('combobox', { name: 'Client *' })).toBeVisible();
    await expect(invoices.getByLabel('Due Date *', { exact: true })).toBeVisible();
    await expect(invoices.getByRole('button', { name: 'Create Invoice' })).toBeDisabled();
    await invoices.getByRole('button', { name: 'Close new invoice form' }).press('Enter');
    await expect(invoices.getByRole('heading', { name: 'New Invoice' })).toBeHidden();
    await expect(newInvoice).toBeFocused();

    await invoices
      .getByRole('button', { name: new RegExp(`^${invoiceNumber} Atlas Labs E2E`) })
      .first()
      .press('Enter');
    await expect(invoices.getByLabel('Due date *', { exact: true })).toBeVisible();
    await invoices
      .getByRole('button', { name: new RegExp(`^${invoiceNumber} Atlas Labs E2E.*Sent`) })
      .press('Enter');
    await expect(invoices.getByLabel('Date', { exact: true })).toBeVisible();
    const { violations } = await new AxeBuilder({ page })
      .include('[role="tabpanel"]')
      .withRules(['button-name', 'select-name', 'label', 'color-contrast'])
      .analyze();
    expect(
      violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }))
    ).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
}
