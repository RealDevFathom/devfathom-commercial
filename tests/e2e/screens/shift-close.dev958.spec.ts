import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import sharp from 'sharp';

import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  branchId,
  inJourneyTenant,
  localJourneyDatabase,
  organizationId,
  prepareJourney,
} from '../journeys/pharmacy-journey-1.fixture';

// DEV-958 visual QA. Three screens, at 375x812 and 1440x900, light and dark:
//   onboarding   the owner's "How you close cash" card on /pharmacy,
//   role-editor  the Close a cash shift entry on the Custom roles card of /organization,
//   counter      a cashier's open shift: Close shift turned off without the permission, on with it.
// Every run asserts the facts (HTTP 200, one H1, no horizontal overflow, no console, page or network
// errors, 44px targets, contrast of the text on the cards). Image files and report.json are written
// only when DEV958_CAPTURE=1, which playwright.dev958-screens.config.ts sets; any other config
// (for example the default one with PHARMACY_E2E=1) runs the assertions and leaves the committed
// evidence untouched. Only the files in KEEP are written; DEV958_ALL=1 writes every combination
// (to DEV958_OUT) for looking at, never for committing.
test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy browser seed.');
test.describe.configure({ mode: 'serial' });

const output = process.env.DEV958_OUT ?? 'qa/pack4/dev-958';
const capturing = process.env.DEV958_CAPTURE === '1';
const everything = process.env.DEV958_ALL === '1';
const KEEP = new Set([
  'onboarding-375-light',
  'onboarding-1440-dark',
  'onboarding-375-dark-focus',
  'role-editor-375-dark',
  'role-editor-1440-light',
  'counter-denied-375-light',
  'counter-denied-1440-dark',
  'counter-allowed-375-dark',
]);
const viewports = [
  { width: 375, height: 812 },
  { width: 1440, height: 900 },
] as const;
const themes = ['light', 'dark'] as const;
const OWNER_EMAIL = 'hina.owner@ow6.example.test';
const CASHIER_CAPABILITY = 'pharmacy:shift-close';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
type Facts = Record<string, unknown>;
const report: Facts[] = [];

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('Set the Pharmacy E2E seed credentials.');
  await page.goto('/login');
  const field = page.locator('input[name="password"]');
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password', exact: true }).click();
    await expect(field).toHaveAttribute('type', 'text', { timeout: 750 });
  }).toPass({ timeout: 30_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const destination = page.waitForURL(/\/(dashboard|pharmacy|team)(?:[/?#]|$)/, {
    waitUntil: 'commit',
  });
  const workspace = page.getByRole('button', { name: /Fathom Pharmacy E2E/i });
  await Promise.race([destination, workspace.waitFor()]);
  if (await workspace.isVisible()) await workspace.click();
  await destination;
}

async function ownerState(browser: Browser, baseURL: string): Promise<StorageState> {
  const context = await browser.newContext({ baseURL });
  try {
    await signIn(await context.newPage(), OWNER_EMAIL);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

const HIDE_DEV_OVERLAY = 'nextjs-portal { visibility: hidden !important; }';
// The shell scrolls inside the viewport; expand it so a clipped element is whole.
const EXPANDED = `
  .studio-viewport { height: auto !important; min-height: 100dvh; }
  .studio-shell { height: auto !important; }
  .studio-canvas { overflow-y: visible !important; }
  ${HIDE_DEV_OVERLAY}
`;

async function writeImage(name: string, image: Buffer) {
  const { data, info } = await sharp(image)
    .png({ palette: true, compressionLevel: 9, effort: 10 })
    .toBuffer({ resolveWithObject: true });
  await mkdir(resolve(output), { recursive: true });
  await writeFile(resolve(output, `${name}.png`), data);
  return {
    file: `${name}.png`,
    pixelWidth: info.width,
    pixelHeight: info.height,
    bytes: data.length,
  };
}

async function shoot(target: Locator, name: string) {
  if (!capturing || !(everything || KEEP.has(name))) return null;
  const image = await target.screenshot({ animations: 'disabled', style: EXPANDED });
  return writeImage(name, image);
}

/** What a reader or a finger meets inside the clipped element: target sizes, contrast, wrapping. */
async function measure(scope: Locator) {
  return scope.evaluate((root) => {
    const toLinear = (v: number) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (c: { r: number; g: number; b: number }) =>
      0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b);
    const canvas = document.createElement('canvas').getContext('2d')!;
    // Resolve any CSS colour (oklch, color-mix) to sRGB by painting it.
    const srgb = (css: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = '#000';
      canvas.fillStyle = css;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    };
    const background = (element: Element) => {
      let node: Element | null = element;
      const layers: Array<{ r: number; g: number; b: number; a: number }> = [];
      while (node) {
        const colour = srgb(getComputedStyle(node).backgroundColor);
        if (colour.a > 0) layers.push(colour);
        if (colour.a === 1) break;
        node = node.parentElement;
      }
      let base = { r: 255, g: 255, b: 255 };
      for (const layer of layers.reverse())
        base = {
          r: layer.r * layer.a + base.r * (1 - layer.a),
          g: layer.g * layer.a + base.g * (1 - layer.a),
          b: layer.b * layer.a + base.b * (1 - layer.a),
        };
      return base;
    };
    const ratio = (a: { r: number; g: number; b: number }, b: typeof a) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const targets = [
      ...root.querySelectorAll<HTMLElement>(
        'button, a[href], select, [role="combobox"], label:has(input[type="radio"])'
      ),
    ]
      .filter((el) => el.offsetParent !== null && getComputedStyle(el).opacity !== '0')
      .filter((el) => !el.matches('select[aria-hidden]'))
      .map((el) => {
        const box = el.getBoundingClientRect();
        return {
          what: (el.textContent ?? el.getAttribute('aria-label') ?? '').trim().slice(0, 40),
          height: Math.round(box.height),
        };
      });
    const texts = [...root.querySelectorAll<HTMLElement>('p, span, legend, label, button')]
      .filter((el) => el.childElementCount === 0 && (el.textContent ?? '').trim().length > 2)
      .filter((el) => el.offsetParent !== null)
      .map((el) => {
        const style = getComputedStyle(el);
        const fg = srgb(style.color);
        const bg = background(el);
        const flat = {
          r: fg.r * fg.a + bg.r * (1 - fg.a),
          g: fg.g * fg.a + bg.g * (1 - fg.a),
          b: fg.b * fg.a + bg.b * (1 - fg.a),
        };
        return {
          text: (el.textContent ?? '').trim().slice(0, 40),
          ratio: Math.round(ratio(flat, bg) * 100) / 100,
          // A disabled control is exempt from the 4.5:1 text rule (WCAG 1.4.3).
          disabled: el.closest('button:disabled, label:has(:disabled)') !== null,
        };
      });
    return { targets, texts };
  });
}

async function openPage(
  browser: Browser,
  baseURL: string,
  state: StorageState | null,
  route: string,
  viewport: { width: number; height: number },
  theme: 'light' | 'dark'
) {
  const context = await browser.newContext({
    baseURL,
    storageState: state ?? undefined,
    viewport,
    deviceScaleFactor: viewport.width === 375 ? 2 : 1,
    colorScheme: theme,
  });
  await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400)
      problems.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  const response = await page.goto(route, { waitUntil: 'load' });
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  return { context, page, problems, status: response?.status() ?? 0 };
}

async function pageFacts(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const canvas = document.querySelector('[data-slot="app-canvas"]');
    return {
      url: location.pathname,
      h1: [...document.querySelectorAll('h1')].map((h) => h.textContent?.trim()),
      overflowX: Math.max(
        root.scrollWidth - root.clientWidth,
        document.body.scrollWidth - root.clientWidth,
        canvas ? canvas.scrollWidth - canvas.clientWidth : 0
      ),
    };
  });
}

function assertSound(
  facts: Awaited<ReturnType<typeof pageFacts>>,
  problems: string[],
  status: number,
  measured: Awaited<ReturnType<typeof measure>>
) {
  expect(status).toBe(200);
  expect(facts.h1).toHaveLength(1);
  expect(facts.overflowX).toBeLessThanOrEqual(0);
  expect(problems).toEqual([]);
  // Every control the clip holds is at least 44px tall, except the single-line links the shell owns.
  for (const target of measured.targets)
    expect(target.height, target.what).toBeGreaterThanOrEqual(44);
  for (const text of measured.texts.filter((item) => !item.disabled))
    expect(text.ratio, text.text).toBeGreaterThanOrEqual(4.5);
}

const owner: { state: StorageState | null } = { state: null };
test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  owner.state = await ownerState(browser, baseURL!);
});
test.afterAll(async () => {
  if (!capturing || report.length === 0) return;
  await mkdir(resolve(output), { recursive: true });
  await writeFile(resolve(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
});

for (const { width, height } of viewports) {
  for (const theme of themes) {
    test(`onboarding cash closing ${width} ${theme}`, async ({ browser, baseURL }) => {
      const { context, page, problems, status } = await openPage(
        browser,
        baseURL!,
        owner.state,
        '/pharmacy',
        { width, height },
        theme
      );
      try {
        const card = page
          .locator('[data-slot="section-card"]')
          .filter({ has: page.getByRole('heading', { name: 'How you close cash' }) });
        await expect(card).toBeVisible();
        await expect(
          card.getByRole('combobox', { name: 'The business day ends at' }).first()
        ).toBeVisible();
        const name = `onboarding-${width}-${theme}`;
        const shot = await shoot(card, name);
        const measured = await measure(card);
        const facts = await pageFacts(page);
        assertSound(facts, problems, status, measured);

        // Keyboard: Tab reaches the checked radio, and its card shows a visible focus ring.
        const radio = card.getByRole('radio', { checked: true }).first();
        await radio.focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        const focused = await card.locator('label:has(input[type="radio"]:focus-visible)').first();
        await expect(focused).toBeVisible();
        const ring = await focused.evaluate((el) => getComputedStyle(el).boxShadow);
        expect(ring).not.toBe('none');
        const focusShot = await shoot(card, `${name}-focus`);
        report.push({
          screen: 'onboarding',
          width,
          theme,
          ...facts,
          focusRing: ring,
          files: [shot, focusShot].filter(Boolean),
          minTarget: Math.min(...measured.targets.map((t) => t.height)),
          minContrast: Math.min(...measured.texts.filter((t) => !t.disabled).map((t) => t.ratio)),
        });
      } finally {
        await context.close();
      }
    });

    test(`role editor ${width} ${theme}`, async ({ browser, baseURL }) => {
      const { context, page, problems, status } = await openPage(
        browser,
        baseURL!,
        owner.state,
        '/organization',
        { width, height },
        theme
      );
      try {
        const entry = page
          .locator('details.rounded-xl')
          .filter({ has: page.getByText(/Close a cash shift \(pharmacy:shift-close\)/) })
          .first();
        await expect(entry).toBeVisible();
        // The sentence under the role's rules names the permission in words.
        await expect(entry.getByText(/Close a cash shift: Count the cash/)).toBeVisible();
        const facts = await pageFacts(page);
        const lineOverflow = await entry.evaluate((el) =>
          [...el.querySelectorAll('summary p')].some((p) => p.scrollWidth > p.clientWidth)
        );
        const measured = await measure(entry.locator('summary').first());
        expect(facts.overflowX).toBeLessThanOrEqual(0);
        expect(lineOverflow).toBe(false);
        expect(status).toBe(200);
        expect(problems).toEqual([]);
        for (const text of measured.texts)
          expect(text.ratio, text.text).toBeGreaterThanOrEqual(4.5);
        const shot = await shoot(entry, `role-editor-${width}-${theme}`);
        report.push({
          screen: 'role-editor',
          width,
          theme,
          ...facts,
          lineOverflow,
          files: [shot].filter(Boolean),
          minContrast: Math.min(...measured.texts.map((t) => t.ratio)),
        });
      } finally {
        await context.close();
      }
    });
  }
}

test.describe('counter', () => {
  let db: ReturnType<typeof localJourneyDatabase>;
  let cashier: StorageState;
  test.beforeAll(async ({ browser, baseURL }) => {
    test.setTimeout(150_000);
    db = localJourneyDatabase();
    await db.connect();
    await prepareJourney(db);
    // The cashier's open shift, made the way the counter makes it: a manager opens the drawer with
    // the float and closes the first shift; the cashier counts the float and opens the next.
    const context = await browser.newContext({
      baseURL: baseURL!,
      viewport: { width: 1440, height: 900 },
    });
    try {
      const page = await context.newPage();
      const counter = `/pharmacy/counter?branchId=${branchId}`;
      const enter = async (email: string) => {
        await context.clearCookies();
        await signIn(page, email);
        await page.goto(counter);
        await expect(
          page.getByRole('heading', { name: 'Counter', exact: true, level: 1 })
        ).toBeVisible();
        await expect(page.getByRole('status', { name: 'Loading pharmacy counter' })).toBeHidden({
          timeout: 60_000,
        });
      };
      await enter(OWNER_EMAIL);
      await page.getByLabel('Opening cash', { exact: true }).fill('100.00');
      await page.getByRole('button', { name: 'Open cash drawer', exact: true }).click();
      const first = page.getByRole('region', { name: /^Your shift · shift 1/ });
      await first.getByRole('button', { name: 'Close shift', exact: true }).click();
      const close = first.getByRole('form', { name: 'Close shift 1' });
      await close.getByLabel('Cash counted (PKR)', { exact: true }).fill('100.00');
      await close.getByRole('button', { name: 'Close shift', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Open the next shift' })).toBeVisible();
      await enter(PHARMACY_E2E.cashierEmail);
      const next = page.getByRole('form', { name: 'Open the next shift' });
      await next.getByLabel('Cash counted in the drawer (PKR)').fill('100.00');
      await next.getByRole('button', { name: 'Open shift', exact: true }).click();
      await expect(page.getByRole('region', { name: /^Your shift · shift 2/ })).toBeVisible();
      cashier = await context.storageState();
    } finally {
      await context.close();
    }
  });
  test.afterAll(async () => {
    await setPermission(true);
    await db?.end();
  });

  async function setPermission(granted: boolean) {
    await inJourneyTenant(db, async (tx) => {
      if (granted)
        await tx.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect)
           VALUES ($1,$2,$3,$4,'ALLOW') ON CONFLICT ("organizationRoleId",capability) DO NOTHING`,
          [
            PHARMACY_E2E.cashierShiftClosePermissionId,
            organizationId,
            PHARMACY_E2E.cashierRoleId,
            CASHIER_CAPABILITY,
          ]
        );
      else
        await tx.query(
          `DELETE FROM organization_role_permissions WHERE "organizationId"=$1 AND "organizationRoleId"=$2 AND capability=$3`,
          [organizationId, PHARMACY_E2E.cashierRoleId, CASHIER_CAPABILITY]
        );
    });
  }

  for (const state of ['denied', 'allowed'] as const) {
    for (const { width, height } of viewports) {
      for (const theme of themes) {
        test(`counter close shift ${state} ${width} ${theme}`, async ({ browser, baseURL }) => {
          await setPermission(state === 'allowed');
          const { context, page, problems, status } = await openPage(
            browser,
            baseURL!,
            cashier,
            `/pharmacy/counter?branchId=${branchId}`,
            { width, height },
            theme
          );
          try {
            await expect(page.getByRole('status', { name: 'Loading pharmacy counter' })).toBeHidden(
              { timeout: 60_000 }
            );
            const shift = page.getByRole('region', { name: /^Your shift · shift 2/ });
            await expect(shift).toBeVisible();
            const button = shift.getByRole('button', { name: 'Close shift', exact: true });
            if (state === 'denied') {
              // The read that decides it answers after the counter paints; wait for it.
              await expect(button).toBeDisabled({ timeout: 30_000 });
              await expect(
                shift.getByText(/You do not have permission to close a shift/)
              ).toBeVisible();
              await expect(button).toHaveAccessibleDescription(/permission to close a shift/);
            } else {
              await expect(button).toBeEnabled();
              await expect(shift.getByText(/You do not have permission/)).toHaveCount(0);
            }
            const facts = await pageFacts(page);
            const measured = await measure(shift);
            assertSound(facts, problems, status, measured);
            const shot = await shoot(shift, `counter-${state}-${width}-${theme}`);
            report.push({
              screen: `counter-${state}`,
              width,
              theme,
              ...facts,
              files: [shot].filter(Boolean),
              minTarget: Math.min(...measured.targets.map((t) => t.height)),
              minContrast: Math.min(
                ...measured.texts.filter((t) => !t.disabled).map((t) => t.ratio)
              ),
            });
          } finally {
            await context.close();
          }
        });
      }
    }
  }
});
