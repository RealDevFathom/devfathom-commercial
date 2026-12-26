import AxeBuilder from '@axe-core/playwright';
import type { Page, TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, expect, signInLearner, signInStaff } from './university-fixture';

async function checkCoursePage(page: Page, info: TestInfo, view: string) {
  for (const width of [375, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(
        (theme) => document.documentElement.setAttribute('data-theme', theme),
        theme
      );
      for (const reducedMotion of ['reduce', 'no-preference'] as const) {
        await page.emulateMedia({ reducedMotion });
        await expect
          .poll(() =>
            page.evaluate(() =>
              Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
            )
          )
          .toBeLessThanOrEqual(width);
      }
      if ((width === 375 && theme === 'dark') || (width === 1440 && theme === 'light')) {
        await page.screenshot({
          path: info.outputPath(view + '-' + width + '.png'),
          fullPage: true,
          animations: 'disabled',
        });
      }
    }
  }
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(audit.violations.map((v) => [v.id, v.nodes.slice(0, 2).map((n) => n.target)])).toEqual([]);
}

test('an instructor publishes course work and responds to a revised student answer', async ({
  page,
  browser,
  baseURL,
}, info) => {
  test.skip(
    info.project.name !== 'chromium-desktop' ||
      process.env.EMAIL_DELIVERY_MODE !== 'capture' ||
      !process.env.EMAIL_CAPTURE_FILE,
    'Requires the disposable pilot with local email capture.'
  );
  const students = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  try {
    const learner = await students.newPage();
    const errors: string[] = [];
    for (const tab of [page, learner]) {
      tab.on('pageerror', (e) => errors.push(e.message));
      tab.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text().slice(0, 240));
      });
    }
    await signInStaff(page, 'university-instructor@pilot.example.test');
    await page.goto('/university/academics/sections?section=CS101');
    await page.getByRole('link', { name: 'Course materials', exact: true }).click();
    const suffix = randomUUID().slice(0, 8);
    const lesson = 'Reading a loop · ' + suffix;
    const assignment = 'Trace the counter · ' + suffix;
    const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const due = date + 'T17:00';
    const draft = async (kind: 'lesson' | 'assignment', title: string, body: string) => {
      await page.getByRole('link', { name: 'New ' + kind }).click();
      await page.locator('[name=title]').fill(title);
      await page.locator('[name=body]').fill(body);
      if (kind === 'assignment') {
        const deadline = page.locator('[name=dueAt]');
        await deadline.fill('2000-01-01T17:00');
        await page.getByRole('button', { name: 'Save draft' }).click();
        await expect(page.getByText(/set a future deadline/)).toBeVisible();
        await expect(page.locator('[name=body]')).toHaveValue(body);
        await deadline.fill(due);
        await checkCoursePage(page, info, 'editor');
      }
      await page.getByRole('button', { name: 'Save draft' }).click();
      await expect(page.getByRole('link', { name: 'Edit draft' })).toBeVisible();
    };
    await draft(
      'lesson',
      lesson,
      'Follow the counter from its initial value until the loop stops.'
    );
    await signInLearner(learner, 'student-6@pilot.example.test');
    await learner.goto('/student');
    await learner.getByRole('link', { name: 'My courses', exact: true }).click();
    const course = learner.getByRole('link', { name: /Programming/ });
    await expect(course).toBeVisible();
    await checkCoursePage(learner, info, 'courses');
    await course.focus();
    await learner.keyboard.press('Enter');
    await expect(learner.getByRole('heading', { name: 'Programming' })).toBeVisible();
    await expect(learner.getByText(lesson)).toHaveCount(0);
    await page.getByRole('button', { name: 'Publish lesson' }).click();
    await expect(page.getByRole('link', { name: 'Edit draft' })).toHaveCount(0);
    await learner.reload();
    await expect(learner.getByText(lesson)).toBeVisible();
    await draft(
      'assignment',
      assignment,
      'A loop starts at zero and increments by two three times. What value does it finish with? Explain your reasoning.'
    );
    await page.getByRole('link', { name: 'Edit draft' }).click();
    await expect(page.locator('[name=dueAt]')).toHaveValue(due);
    await page.getByRole('link', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Publish assignment' }).click();
    await page.waitForURL(/reviews=1/);
    await learner.reload();
    const work = learner.getByRole('article').filter({ hasText: assignment });
    await expect(work.locator('time').first()).toHaveAttribute('datetime', date + 'T12:00:00.000Z');
    await checkCoursePage(learner, info, 'assignment');
    const answer = work.getByRole('textbox', { name: 'Your answer' });
    await answer.fill('Six.');
    await learner.keyboard.press('Tab');
    await expect(work.getByRole('button', { name: 'Submit answer', exact: true })).toBeFocused();
    await work.getByRole('button', { name: 'Submit answer', exact: true }).click();
    await expect(work.getByText('Submitted answer', { exact: true })).toBeVisible();
    await expect(work.getByRole('button', { name: 'Resubmit answer' })).toBeDisabled();
    const revision = 'Six. The counter moves from 0 to 2, then 4, then 6.';
    await answer.fill(revision);
    await work.getByRole('button', { name: 'Resubmit answer' }).click();
    await expect(work.locator('p').filter({ hasText: revision })).toBeVisible();
    await page.reload();
    await expect(page.getByText(revision, { exact: true })).toBeVisible();
    await checkCoursePage(page, info, 'review');
    const feedback = 'Correct. Your trace shows all three steps.';
    await page.locator('[name=feedback]').fill(feedback);
    await page.getByRole('button', { name: 'Send feedback' }).click();
    await expect(page.getByText(feedback)).toBeVisible();
    await learner.reload();
    await expect(work.getByText(feedback)).toBeVisible();
    await expect(answer).toHaveCount(0);
    await learner.getByRole('link', { name: 'اردو' }).click();
    await expect(learner.locator('main')).toHaveAttribute('dir', 'rtl');
    await expect(work.getByText(feedback)).toBeVisible();
    await checkCoursePage(learner, info, 'feedback-ur');
    expect(errors).toEqual([]);
    await learner.goto('/student/courses?section=CS102');
    await expect(learner.locator('h1')).toContainText('Course unavailable');
    await expect(learner.locator('article')).toHaveCount(0);
  } finally {
    await students.close();
  }
});
