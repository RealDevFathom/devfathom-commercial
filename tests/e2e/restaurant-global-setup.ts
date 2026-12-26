import { signInRestaurantAdmin } from './fixtures/restaurant-actor-accessibility';
import { chromium, type FullConfig } from '@playwright/test';

export default async function prewarmRestaurantRoutes(config: FullConfig) {
  const baseURL = config.projects[0]?.use.baseURL;
  if (typeof baseURL !== 'string') {
    throw new Error('Restaurant integrated E2E requires a string baseURL.');
  }

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const enrollmentRequest = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname === '/api/restaurant/terminal/establish' && request.method() === 'POST';
    });
    const response = await page.goto(new URL('/kds', baseURL).href);
    if (!response?.ok()) {
      throw new Error(`Restaurant KDS prewarm returned HTTP ${response?.status() ?? 'unknown'}.`);
    }
    await enrollmentRequest;
    // Each integrated spec runs on a new local clone. Enroll its approver here,
    // outside test traces, video and failure screenshots, before recording any journeys.
    const admin = await browser.newPage();
    // Playwright forks its serial worker after global setup. Pass the enrolled
    // key only to approval scenarios on this clone, without a storage-state file.
    delete process.env.RESTAURANT_E2E_APPROVAL_KEY;
    const spec = process.env.RESTAURANT_E2E_SPEC_FILE;
    await signInRestaurantAdmin(admin, (key) => {
      if (
        !spec ||
        [
          'restaurant-input-recovery-acceptance.spec.ts',
          'restaurant-integrated.spec.ts',
          'restaurant-pos-kds.spec.ts',
        ].includes(spec)
      ) {
        process.env.RESTAURANT_E2E_APPROVAL_KEY = key;
      }
    });
    return () => {
      delete process.env.RESTAURANT_E2E_APPROVAL_KEY;
    };
  } finally {
    await browser.close();
  }
}
