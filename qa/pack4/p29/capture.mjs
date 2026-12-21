// Opt-in visual capture for the card refund review screens (P29). Never run by a test runner.
//
//   P29_CAPTURE=1 P29_BASE_URL=http://127.0.0.1:4331 P29_OUT=qa/pack4/p29 \
//   PHARMACY_E2E_ADMIN_EMAIL=... PHARMACY_E2E_ADMIN_PASSWORD=... node qa/pack4/p29/capture.mjs
//
// Needs the seeded disposable pharmacy workspace (scripts/seed-pharmacy-e2e.ts) running locally,
// the owner granted finance:read and finance:manage, and one payment awaiting review at the
// branch. No card terminal provider is bound in the product, so the counter's terminal answers
// (availability, attempt) are replaced in the browser; everything else is the running app.
// Without P29_CAPTURE=1 this exits at once and writes nothing.
import { chromium } from 'playwright';

if (process.env.P29_CAPTURE !== '1') {
  console.log('Skipped: set P29_CAPTURE=1 to capture screenshots.');
  process.exit(0);
}
const base = process.env.P29_BASE_URL ?? 'http://127.0.0.1:4331';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) throw new Error('Local app only.');
const out = process.env.P29_OUT ?? 'qa/pack4/p29';
const email = process.env.PHARMACY_E2E_ADMIN_EMAIL;
const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
if (!email || !password) throw new Error('The seeded login is required.');
const only = process.env.P29_ONLY ?? '';

const late = (mayResolve) => ({
  attemptKey: 'qa-attempt-late-0001',
  phase: 'MANUAL_REVIEW',
  amountMinor: 125050,
  currency: 'PKR',
  open: true,
  canCheckStatus: false,
  statusChecks: 0,
  cardBrand: null,
  cardLast4: null,
  declineCode: null,
  reviewReason: 'Late approval: customer may have been charged twice',
  chargeReported: true,
  needsVerifiedAmount: true,
  approvedAmountMinor: null,
  reviewAccess: {
    mayResolve,
    mayPostRefund: mayResolve,
    selfResolve: false,
    askName: 'Counter Gate Admin',
  },
});

const procedureNames = (url) =>
  decodeURIComponent(new URL(url).pathname.replace('/api/trpc/', '')).split(',');

async function mockTerminal(page, state) {
  await page.route('**/api/trpc/**', async (route) => {
    const names = procedureNames(route.request().url());
    if (!names.some((name) => name.startsWith('pharmacyCardTerminal.'))) return route.continue();
    const real = await route.fetch();
    const body = await real.json();
    const patched = body.map((entry, index) => {
      const name = names[index];
      if (name === 'pharmacyCardTerminal.availability')
        return {
          result: { data: { json: { available: true, currency: 'PKR', mayResolveReview: true } } },
        };
      if (name === 'pharmacyCardTerminal.attempt')
        return {
          result: {
            data: {
              json: {
                lateReviews: [late(state.mayResolve)],
                ...late(state.mayResolve),
                reviewAccess: null,
              },
            },
          },
        };
      return entry;
    });
    await route.fulfill({ response: real, json: patched });
  });
}

async function signIn(page) {
  await page.goto(base + '/login');
  await page.getByRole('button', { name: 'Show password' }).click();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const chooser = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  await page.waitForURL(/\/dashboard|\/select|\/choose/, { timeout: 90_000 }).catch(() => {});
  if (await chooser.isVisible({ timeout: 3_000 }).catch(() => false)) await chooser.click();
  await page.waitForLoadState('networkidle');
}

async function ensureBill(page) {
  await page.goto(base + '/pharmacy/counter', { waitUntil: 'networkidle', timeout: 90_000 });
  const cash = page.getByLabel('Opening cash', { exact: true });
  if (await cash.isVisible().catch(() => false)) {
    await cash.fill('0');
    await page.getByRole('button', { name: 'Open drawer' }).click();
    await page
      .getByRole('status')
      .filter({ hasText: /Cash drawer opened/i })
      .waitFor();
  }
  const lines = page.getByRole('table', { name: 'Cart lines' });
  // A bill left open by an earlier capture is reused; otherwise one line is scanned in.
  if (!(await lines.isVisible({ timeout: 4_000 }).catch(() => false))) {
    await page.keyboard.press('F2');
    const scan = page.getByLabel('Scan or search');
    await scan.fill('Fathomcof');
    await page
      .getByRole('list', { name: 'Search results' })
      .getByRole('listitem')
      .first()
      .waitFor({ timeout: 20_000 });
    await scan.press('Enter');
    await lines.waitFor({ timeout: 30_000 });
  }
}

async function openCounterPayment(page) {
  await ensureBill(page);
  await page.keyboard.press('F9');
  await page.getByRole('dialog', { name: /^Take payment/ }).waitFor();
}

const shots = [
  { slug: 'counter-late-review', run: 'counter', mayResolve: true },
  { slug: 'counter-late-review-ask', run: 'counter', mayResolve: false, scratch: true },
  { slug: 'refund-review', run: 'refunds' },
];
const browser = await chromium.launch({
  ...(process.env.P29_CHROMIUM ? { executablePath: process.env.P29_CHROMIUM } : {}),
  args: ['--no-sandbox'],
});
const problems = [];
// One sign-in, reused: repeated sign-ins from one address are rate limited.
const loginContext = await browser.newContext();
const loginPage = await loginContext.newPage();
await signIn(loginPage);
// The one bill every capture reuses (the counter remembers its open bill in the browser).
if (shots.some((shot) => shot.run === 'counter')) await ensureBill(loginPage);
const session = await loginContext.storageState();
await loginContext.close();
for (const shot of shots) {
  if (shot.scratch && process.env.P29_SCRATCH !== '1') continue;
  if (only && !shot.slug.includes(only)) continue;
  for (const theme of ['light', 'dark']) {
    for (const width of [375, 1440]) {
      const context = await browser.newContext({
        viewport: { width, height: width === 375 ? 2200 : 1700 },
        colorScheme: theme,
        reducedMotion: 'reduce',
        storageState: session,
      });
      await context.addInitScript((value) => {
        try {
          localStorage.setItem('theme', value);
        } catch {}
      }, theme);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      if (shot.run === 'counter') {
        await mockTerminal(page, shot);
        await openCounterPayment(page);
        await page
          .getByRole('heading', { name: /Card payment|Card terminal/i })
          .first()
          .waitFor({ timeout: 15_000 })
          .catch(() => {});
        await page.waitForTimeout(1500);
      } else {
        await page.goto(base + '/pharmacy/accounts/provider-refunds', {
          waitUntil: 'networkidle',
          timeout: 90_000,
        });
        await page
          .getByRole('heading', { name: 'Payments awaiting review' })
          .waitFor({ timeout: 30_000 });
      }
      await page.evaluate(
        (value) => document.documentElement.setAttribute('data-theme', value),
        theme
      );
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      const dialog = page.getByRole('dialog', { name: /^Take payment/ });
      const target = shot.run === 'counter' && (await dialog.count()) ? dialog : page;
      await target.screenshot({ path: `${out}/${shot.slug}.${theme}.${width}.png` });
      if (overflow > 0)
        problems.push(`${shot.slug} ${theme} ${width}: horizontal overflow ${overflow}px`);
      if (errors.length)
        problems.push(`${shot.slug} ${theme} ${width}: ${errors.slice(0, 3).join(' | ')}`);
      await context.close();
    }
  }
}
await browser.close();
console.log(problems.length ? problems.join('\n') : 'No overflow or console errors.');
