// @vitest-environment node
import { chromium } from '@playwright/test';
import { expect, it } from 'vitest';

const baseURL = process.env.BOARD_TASK_QA_BASE_URL;

// Use the documented disposable demo seed and the normal tenant sign-in.
it.runIf(Boolean(baseURL)).each(['light', 'dark'])(
  'reveals both task removal buttons on Tab with the pointer outside the sheet (%s)',
  async (theme) => {
    const password = process.env.SEED_PASSWORD;
    if (!baseURL || !password) throw new Error('The synthetic board fixture is required.');
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: ['--no-sandbox'],
    });
    try {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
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
      await page.keyboard.press('Enter');
      const sheet = page.getByRole('dialog');
      const names = [/^Remove Feature label$/, /^Remove .+ from assignees$/];
      const buttons = names.map((name) => sheet.getByRole('button', { name }));
      for (const button of buttons) await button.waitFor();
      expect(await page.locator('html').getAttribute('data-theme')).toBe(theme);
      const sheetRect = await sheet.boundingBox();
      if (!sheetRect) throw new Error('The task sheet did not open.');
      const pointer = { x: 8, y: 450 };
      expect(pointer.x).toBeLessThan(sheetRect.x);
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

      console.info(JSON.stringify({ theme, pointer, restingOpacity, focused }));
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
    } finally {
      await browser.close();
    }
  },
  60_000
);
