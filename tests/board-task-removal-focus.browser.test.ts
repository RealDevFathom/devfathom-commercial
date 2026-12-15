// @vitest-environment node
import { chromium } from '@playwright/test';
import { expect, it } from 'vitest';

const baseURL = process.env.BOARD_TASK_QA_BASE_URL;
const viewports = [375, 1440].flatMap((width) =>
  ['light', 'dark'].map((theme) => ({ width, theme }))
);

// Use the documented disposable demo seed and the normal tenant sign-in.
it.runIf(Boolean(baseURL)).each(viewports)(
  'preserves task keyboard controls at $width px in $theme mode',
  async ({ width, theme }) => {
    const password = process.env.SEED_PASSWORD;
    if (!baseURL || !password) throw new Error('The synthetic board fixture is required.');
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: ['--no-sandbox'],
    });
    try {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        reducedMotion: 'reduce',
      });
      await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
      const page = await context.newPage();
      await page.goto(new URL('/login?callbackUrl=%2Fprojects', baseURL).href);
      await page.getByLabel('Email', { exact: true }).fill('alex@company.com');
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL('**/projects');
      await page
        .getByRole('link', { name: /Northwind Delivery Platform/ })
        .first()
        .click();
      await page.getByRole('tab', { name: 'Board', exact: true }).click();
      await page.locator('main a[href*="/board/"]').first().click();

      const task = page
        .locator('main [data-rfd-drag-handle-draggable-id][class*="group/card"]')
        .filter({ hasText: 'Implement real-time GPS tracking' });
      await task.focus();
      expect(await task.getByRole('button').count()).toBe(0);
      const card = task.locator('..');
      const select = card.getByRole('button', { name: 'Select task', exact: true });
      await page.keyboard.press('Tab');
      expect(await select.evaluate((element) => element === document.activeElement)).toBe(true);
      await page.keyboard.press('Enter');
      await card.getByRole('button', { name: 'Deselect task', exact: true }).waitFor();
      expect(await page.getByRole('dialog').count()).toBe(0);
      await page.getByRole('button', { name: 'Done', exact: true }).press('Enter');

      await task.focus();
      await page.keyboard.press('Enter');
      const sheet = page.getByRole('dialog');
      const names = [/^Remove Feature label$/, /^Remove .+ from assignees$/];
      const buttons = names.map((name) => sheet.getByRole('button', { name }));
      for (const button of buttons) await button.waitFor();
      expect(await page.locator('html').getAttribute('data-theme')).toBe(theme);
      const sheetRect = await sheet.boundingBox();
      if (!sheetRect) throw new Error('The task sheet did not open.');
      // The sheet spans the phone viewport, so park the pointer away from both chips.
      const pointer = width === 375 ? { x: 2, y: 2 } : { x: 8, y: 450 };
      if (width === 1440) expect(pointer.x).toBeLessThan(sheetRect.x);
      await page.mouse.move(pointer.x, pointer.y);

      const restingOpacity = await Promise.all(
        buttons.map((button) => button.evaluate((element) => getComputedStyle(element).opacity))
      );
      const focused = [];
      for (const name of names) {
        const button = sheet.getByRole('button', { name });
        // Reach each target exclusively by Tab and leave hover off throughout the walk.
        let reached = false;
        for (let tab = 0; tab < 60 && !reached; tab++) {
          await page.keyboard.press('Tab');
          reached = await button.evaluate((element) => element === document.activeElement);
        }
        expect(reached, String(name)).toBe(true);
        focused.push(
          await button.evaluate(async (element) => {
            void getComputedStyle(element).opacity;
            await Promise.all(element.getAnimations().map((animation) => animation.finished));
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return {
              name: element.getAttribute('aria-label'),
              focusVisible: element.matches(':focus-visible'),
              groupHovered: element.parentElement!.matches(':hover'),
              exposed: element.contains(
                document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
              ),
              opacity: style.opacity,
              outlineStyle: style.outlineStyle,
              outlineWidth: style.outlineWidth,
              outlineColor: style.outlineColor,
              ringToken: style.getPropertyValue('--ring').trim(),
            };
          })
        );
      }

      console.info(JSON.stringify({ width, theme, pointer, restingOpacity, focused }));
      expect(restingOpacity).toEqual(['0', '0']);
      for (const state of focused) {
        expect(state, state.name ?? '').toMatchObject({
          focusVisible: true,
          groupHovered: false,
          exposed: true,
          opacity: '1',
          outlineStyle: 'solid',
        });
        expect(parseFloat(state.outlineWidth)).toBeGreaterThanOrEqual(2);
        expect(state.outlineColor).not.toBe('rgba(0, 0, 0, 0)');
      }

      const itemNames = [
        'Set up WebSocket server',
        'Create GPS update handler',
        'Build map component',
        'Add driver location markers',
      ];
      expect(await sheet.getByRole('checkbox').count()).toBe(itemNames.length);
      const checkboxes = itemNames.map((name) =>
        sheet.getByRole('checkbox', { name, exact: true })
      );
      for (const [index, checkbox] of checkboxes.entries()) {
        expect(await checkbox.count(), itemNames[index]).toBe(1);
      }
      const checkedStates = () => Promise.all(checkboxes.map((checkbox) => checkbox.isChecked()));
      const initial = [true, true, false, false];
      expect(await checkedStates()).toEqual(initial);

      const target = sheet.getByRole('checkbox', { name: 'Build map component', exact: true });
      await target.focus();
      await page.keyboard.press('Space');
      await expect.poll(checkedStates, { timeout: 8000 }).toEqual([true, true, true, false]);
      expect(await target.evaluate((element) => element === document.activeElement)).toBe(true);
      await page.keyboard.press('Space');
      await expect.poll(checkedStates, { timeout: 8000 }).toEqual(initial);

      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      await expect
        .poll(() => task.evaluate((element) => element === document.activeElement))
        .toBe(true);
      console.info(
        JSON.stringify({ width, theme, itemNames, initial, afterSpace: [true, true, true, false] })
      );
    } finally {
      await browser.close();
    }
  },
  60_000
);
