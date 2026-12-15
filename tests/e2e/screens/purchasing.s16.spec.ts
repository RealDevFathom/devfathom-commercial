import { resolve } from 'node:path';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type ConsoleMessage,
  type Page,
  type Request,
  type Response,
} from '@playwright/test';
import pg from 'pg';

import { resolvePharmacyE2eDatabaseUrl } from '../../../scripts/pharmacy-e2e-environment';
import { PHARMACY_ROLE_TEMPLATES } from '../../../src/lib/vertical-catalog';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');
test.skip(({ isMobile }) => Boolean(isMobile), 'This spec drives its own viewport matrix.');
test.describe.configure({ mode: 'default', timeout: 120_000, retries: 0 });

const root = '/pharmacy/purchasing';
const widths = [375, 768, 1024, 1440];
const themes = ['light', 'dark'] as const;
const ownerEmail = 'owner.s16@pharmacy-counter-e2e.devfathom.invalid';
// Use the purchasing tab labels, and the primary workflow available on the fresh seed.
const screens = [
  {
    slug: 'overview',
    suffix: '',
    menu: 'Overview',
    action: 'Open the supplier register',
    role: 'link',
  },
  {
    slug: 'suppliers',
    suffix: '/suppliers',
    menu: 'Suppliers',
    action: 'Add supplier',
    role: 'button',
  },
  {
    slug: 'orders',
    suffix: '/orders',
    menu: 'Requisitions & orders',
    action: 'Draft requisition',
    role: 'button',
  },
  { slug: 'reorder', suffix: '/reorder', menu: 'Reorder', action: 'Recalculate', role: 'button' },
  {
    slug: 'receiving',
    suffix: '/receiving',
    menu: 'Goods in',
    action: 'Find line',
    role: 'button',
  },
  {
    slug: 'returns',
    suffix: '/returns',
    menu: 'Returns & claims',
    action: 'Draft return',
    role: 'button',
  },
  {
    slug: 'price-lists',
    suffix: '/price-lists',
    menu: 'Price lists',
    action: 'Supplier',
    role: 'combobox',
  },
] as const;
type Screen = (typeof screens)[number];
type State = Awaited<ReturnType<BrowserContext['storageState']>>;
let origin: string;

// The counter seed includes the cashier and procurement package, but its administrator
// is not an owner. Add a distinct synthetic actor with the canonical Owner template.
async function seedOwner(connectionString: string) {
  const template = PHARMACY_ROLE_TEMPLATES.find(({ key }) => key === 'owner');
  if (!template) throw new Error('The pharmacy Owner template is missing.');
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    const role = await db.query(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    const organization = PHARMACY_E2E.organizationId;
    await db.query('BEGIN');
    await db.query(
      "SELECT set_config('app.current_organization_id', $1, true), set_config('app.is_platform_admin', 'false', true)",
      [organization]
    );
    const ownerRole = await db.query<{ id: string }>(
      `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
       VALUES ('role_s16_owner', $1, $2, $3, $4, now())
       ON CONFLICT ("organizationId", key) DO UPDATE SET key = EXCLUDED.key
       RETURNING id`,
      [organization, template.key, template.name, template.isSystem]
    );
    const roleId = ownerRole.rows[0]!.id;
    await db.query(
      `INSERT INTO organization_role_permissions
         (id, "organizationId", "organizationRoleId", capability, effect)
       SELECT 'permission_s16_owner_' || ordinality, $1, $2, capability, 'ALLOW'
       FROM unnest($3::text[]) WITH ORDINALITY AS grants(capability, ordinality)
       ON CONFLICT ("organizationRoleId", capability) DO NOTHING`,
      [organization, roleId, template.capabilities]
    );
    const actor = await db.query(
      `INSERT INTO users (id, "organizationId", "organizationRoleId", name, email, password,
                           role, department, title, "updatedAt")
       SELECT 'user_s16_owner', "organizationId", $1, 'Synthetic Owner', $2, password,
              'ADMIN', department, 'Owner', now()
       FROM users WHERE id = $3 AND "organizationId" = $4
       ON CONFLICT (id) DO UPDATE SET "organizationRoleId" = EXCLUDED."organizationRoleId",
                                      password = EXCLUDED.password`,
      [roleId, ownerEmail, PHARMACY_E2E.adminId, organization]
    );
    expect(actor.rowCount, 'Run scripts/seed-pharmacy-e2e.ts first').toBe(1);
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}

async function signIn(page: Page, email: string) {
  const password = process.env.PHARMACY_E2E_ADMIN_PASSWORD;
  if (!password) throw new Error('PHARMACY_E2E_ADMIN_PASSWORD is required.');
  await page.goto('/login');
  // The reveal control proves that the form can submit through its hydrated handler.
  const field = page.getByLabel('Password', { exact: true });
  await expect(async () => {
    if ((await field.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(field).toHaveAttribute('type', 'text', { timeout: 1_000 });
  }).toPass({ timeout: 60_000 });
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const workspace = page.getByRole('button', { name: 'Fathom Pharmacy E2E', exact: true });
  const dashboard = /\/(?:dashboard|pharmacy)(?:\/|\?|$)/;
  await expect
    .poll(async () => dashboard.test(page.url()) || (await workspace.isVisible()), {
      timeout: 45_000,
    })
    .toBe(true);
  if (await workspace.isVisible()) await workspace.click();
  await expect(page).toHaveURL(dashboard);
  return page.context().storageState();
}

test.beforeAll(async ({ baseURL }) => {
  test.setTimeout(180_000);
  const connectionString = resolvePharmacyE2eDatabaseUrl();
  const local = ['localhost', '127.0.0.1', '[::1]'];
  const target = new URL(baseURL ?? 'http://localhost:4319');
  if (
    process.env.STAGING_DEMO_SEED === '1' ||
    !local.includes(new URL(connectionString).hostname) ||
    !(local.includes(target.hostname) || target.hostname.endsWith('.localhost'))
  ) {
    throw new Error('S16 requires a disposable loopback app and database.');
  }
  target.hostname = 'pharmacy-counter-e2e.localhost';
  origin = target.origin;
  await seedOwner(connectionString);
});

const noAccess = 'You do not have purchasing access';
const loadingPriceLists = /Loading imported lists|Loading suppliers and imported lists/;
const loadError = /could not be loaded|could not load|Internal Server Error|Application error/i;

function observeErrors(page: Page) {
  const errors: string[] = [];
  const consoleError = (message: ConsoleMessage) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  };
  const pageError = (error: Error) => errors.push(`page: ${error.message}`);
  const failed = (request: Request) => {
    const reason = request.failure()?.errorText;
    // An abandoned speculative route fetch is not a failed page-load request.
    // Keep real request aborts and every HTTP error, including prefetch errors.
    if (reason === 'net::ERR_ABORTED' && request.headers()['next-router-prefetch']) return;
    errors.push(`${request.method()} ${request.url()}: ${reason}`);
  };
  const badStatus = (response: Response) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  };
  page.on('console', consoleError);
  page.on('pageerror', pageError);
  page.on('requestfailed', failed);
  page.on('response', badStatus);
  return {
    errors,
    stop: () => {
      page.off('console', consoleError);
      page.off('pageerror', pageError);
      page.off('requestfailed', failed);
      page.off('response', badStatus);
    },
  };
}

async function open(page: Page, screen: Screen, actor: 'owner' | 'cashier') {
  const route = root + screen.suffix;
  const response = await page.goto(route);
  expect(response?.ok()).toBe(true);
  expect(new URL(page.url()).pathname).toBe(route);
  const main = page.getByRole('main');
  const tabs = main.getByRole('navigation', { name: 'Purchasing surfaces' });
  const tab = tabs.getByRole('link', { name: screen.menu, exact: true });
  const denial = main.getByRole('heading', { name: noAccess, exact: true });
  await expect(actor === 'owner' ? tab : tab.or(denial)).toBeVisible({ timeout: 60_000 });
  if (screen.slug === 'price-lists') await expect(main.getByText(loadingPriceLists)).toHaveCount(0);
  // Let startup fetches finish before the next navigation or the browser would
  // report cancellations caused by the test itself as page-load failures.
  await page.waitForLoadState('networkidle', { timeout: 45_000 });
  return { main, tab };
}

const controls = [
  'button',
  'a[href]',
  'input:not([type=hidden])',
  'select',
  'textarea',
  'summary',
  '[contenteditable=true]',
  '[role=button]',
  '[role=link]',
  '[role=checkbox]',
  '[role=combobox]',
  '[role=listbox]',
  '[role=radio]',
  '[role=searchbox]',
  '[role=slider]',
  '[role=spinbutton]',
  '[role=switch]',
  '[role=textbox]',
].join(', ');

async function checkAccessibleNames(page: Page) {
  const unnamed: string[] = [];
  for (const control of await page.locator(controls).filter({ visible: true }).all()) {
    // A native SelectField bridge is intentionally absent from the accessibility tree.
    const description = await control.evaluate((node) =>
      node.closest('[aria-hidden=true], [inert]')
        ? null
        : node.getAttribute('name') || node.id || node.outerHTML.slice(0, 160)
    );
    if (!description) continue;
    try {
      await expect(control).toHaveAccessibleName(/\S/, { timeout: 500 });
    } catch {
      unnamed.push(description);
    }
  }
  return unnamed;
}

async function checkKeyboard(page: Page, screen: Screen) {
  const main = page.getByRole('main');
  const action = main.getByRole(screen.role, { name: screen.action, exact: true });
  if ((await action.count()) !== 1 || !(await action.isVisible()) || !(await action.isEnabled())) {
    return `Expected one visible, enabled "${screen.action}" ${screen.role}`;
  }
  const focusStyle = () =>
    action.evaluate((node) => {
      const { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor } =
        getComputedStyle(node);
      return { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor };
    });
  const before = await focusStyle();
  const visited = await page.evaluateHandle(() => ({
    seen: new Set<Element>(),
    previous: null as Element | null,
  }));
  try {
    for (let step = 0; step < 200; step++) {
      await page.keyboard.press('Tab');
      if (await action.evaluate((node) => node === document.activeElement)) break;
      const cycled = await visited.evaluate((state) => {
        const active = document.activeElement;
        // A native date input can advance through multiple fields on one element.
        if (!active || state.previous === active) return false;
        state.previous = active;
        if (state.seen.has(active)) return true;
        state.seen.add(active);
        return false;
      });
      if (cycled) break;
    }
    if (!(await action.evaluate((node) => node === document.activeElement))) {
      return 'Tab did not reach the main action without cycling';
    }
    await expect(action).toBeInViewport();
    if (!(await action.evaluate((node) => node.matches(':focus-visible')))) {
      return 'The focused action does not match :focus-visible';
    }
    const hasIndicator = async () => {
      const focused = await focusStyle();
      const visibleOutline =
        !['none', 'hidden'].includes(focused.outlineStyle) &&
        parseFloat(focused.outlineWidth) > 0 &&
        !['transparent', 'rgba(0, 0, 0, 0)'].includes(focused.outlineColor);
      return (
        visibleOutline ||
        (focused.boxShadow !== 'none' && focused.boxShadow !== before.boxShadow) ||
        focused.borderColor !== before.borderColor
      );
    };
    try {
      await expect.poll(hasIndicator, { timeout: 1_000 }).toBe(true);
      return null;
    } catch {
      return 'The focused action has no visible outline, shadow, or border change';
    }
  } finally {
    await visited.dispose();
  }
}

const forbiddenText = {
  'permission keys': /\b(?:pharmacy|reports|finance|admin|inventory)(?::|\.)(?:[a-z][\w:-]*|\*)/g,
  'record ids':
    /\b(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|c[a-z0-9]{24}|(?:branch|lot|user|org|pharmacy)_\w+)\b/g,
  'unrendered values': /\b(?:undefined|null|NaN)\b/g,
  'raw enums':
    /\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|DRAFT|SUBMITTED|APPROVED|REJECTED|SENT|RECEIVING|CANCELLED|POSTED|REVERSED|OPEN|RESOLVED|DISPATCHED|SETTLED|SHORTAGE|OVERAGE|DAMAGE|BOX|STRIP|UNIT)\b/g,
  'UTC times':
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:(?:AM|PM)\s*)?(?:UTC|GMT|Z|\+00:?00)\b/gi,
};

async function newSession(browser: Browser, email: string) {
  const page = await browser.newPage({ baseURL: origin });
  try {
    return await signIn(page, email);
  } finally {
    await page.close();
  }
}

async function measureOverflow(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const main = document.querySelector('main');
    return {
      document: Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth,
      canvas: main ? main.scrollWidth - main.clientWidth : 0,
    };
  });
}

async function renderedCopy(page: Page) {
  return page.locator('body').evaluate((body) => {
    // Read authored text, not the uppercase presentation of Studio eyebrows
    // or the labels of unopened, accessibility-hidden native select bridges.
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const visible: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!node.textContent?.trim() || !parent || parent.closest('.sr-only, [hidden], option'))
        continue;
      if (getComputedStyle(parent).visibility !== 'visible') continue;
      range.selectNodeContents(node);
      if ([...range.getClientRects()].some(({ width, height }) => width > 0 && height > 0)) {
        visible.push(node.textContent);
      }
    }
    return visible.join(' ');
  });
}

async function ownerVariant(
  page: Page,
  screen: Screen,
  width: number,
  theme: (typeof themes)[number]
) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
  if (page.url() !== 'about:blank') {
    await page.evaluate((value) => localStorage.setItem('theme', value), theme);
  }
  const { errors, stop } = observeErrors(page);
  try {
    const { tab } = await open(page, screen, 'owner');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(tab).toHaveAttribute('aria-current', 'page');
    const headings = await page.locator('h1').allTextContents();
    const overflow = await measureOverflow(page);
    const unnamed = await checkAccessibleNames(page);
    const visibleText = await renderedCopy(page);
    // The Studio canvas, not the document, normally scrolls vertically. Uncap
    // its height for the capture only, after measuring the real layout.
    await page.screenshot({
      path: resolve('qa/pack4/s16', `${screen.slug}-${width}-${theme}.png`),
      fullPage: true,
      animations: 'disabled',
      caret: 'initial',
      style: `
        .studio-viewport { height: auto !important; min-height: 100dvh; }
        .studio-shell { height: auto !important; }
        .studio-canvas { overflow-y: visible !important; }
      `,
    });
    const keyboard = await checkKeyboard(page, screen);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(
      true
    );
    await expect(tab).toBeVisible();
    const reducedOverflow = await measureOverflow(page);
    return {
      variant: `${width}px ${theme}`,
      headings,
      overflow,
      reducedOverflow,
      unnamed,
      visibleText,
      keyboard,
      errors,
    };
  } finally {
    stop();
  }
}

type Observation = Awaited<ReturnType<typeof ownerVariant>>;
type Check =
  | 'heading'
  | 'overflow'
  | 'names'
  | 'keyboard'
  | 'internalText'
  | 'rawEnums'
  | 'utcTimes'
  | 'health';

const checks: Record<Check, (view: Observation, screen: Screen) => void> = {
  heading: ({ headings, variant }, screen) => {
    expect.soft(headings, `${variant}: H1 matches the purchasing tab`).toEqual([screen.menu]);
  },
  overflow: ({ overflow, reducedOverflow, variant }) => {
    for (const [motion, sizes] of [
      ['normal', overflow],
      ['reduced', reducedOverflow],
    ] as const) {
      expect
        .soft(sizes.document, `${variant}, ${motion}: document has no sideways scroll`)
        .toBeLessThanOrEqual(0);
      expect
        .soft(
          sizes.canvas,
          `${variant}, ${motion}: only bounded controls and tables may scroll sideways`
        )
        .toBeLessThanOrEqual(0);
    }
  },
  names: ({ unnamed, variant }) => {
    expect
      .soft(unnamed, `${variant}: all visible interactive controls have accessible names`)
      .toEqual([]);
  },
  keyboard: ({ keyboard, variant }) => {
    expect
      .soft(keyboard, `${variant}: Tab reaches the visibly focused main action without a trap`)
      .toBeNull();
  },
  internalText: ({ visibleText, variant }) => {
    for (const [kind, pattern] of Object.entries(forbiddenText)) {
      if (kind !== 'raw enums' && kind !== 'UTC times') {
        expect.soft(visibleText.match(pattern) ?? [], `${variant}: no ${kind}`).toEqual([]);
      }
    }
  },
  rawEnums: ({ visibleText, variant }) => {
    expect
      .soft(visibleText.match(forbiddenText['raw enums']) ?? [], `${variant}: no raw enums`)
      .toEqual([]);
  },
  utcTimes: ({ visibleText, variant }) => {
    expect
      .soft(visibleText.match(forbiddenText['UTC times']) ?? [], `${variant}: no UTC times`)
      .toEqual([]);
  },
  health: ({ errors, visibleText, variant }) => {
    expect.soft(visibleText, `${variant}: no load failure text`).not.toMatch(loadError);
    expect
      .soft(errors, `${variant}: no console errors, failed requests or HTTP errors`)
      .toEqual([]);
  },
};

test.describe('seeded owner', () => {
  let owner: State;
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    owner = await newSession(browser, ownerEmail);
  });

  for (const screen of screens) {
    test.describe(screen.slug, () => {
      let matrix: Observation[];
      test.beforeAll(async ({ browser }) => {
        test.setTimeout(240_000);
        matrix = [];
        const page = await browser.newPage({
          baseURL: origin,
          storageState: owner,
          timezoneId: 'Asia/Karachi',
        });
        try {
          await page.addInitScript(() => {
            if (!localStorage.getItem('theme')) localStorage.setItem('theme', 'light');
          });
          for (const width of widths) {
            for (const theme of themes) {
              await test.step(`Capture ${width}px ${theme}`, async () => {
                matrix.push(await ownerVariant(page, screen, width, theme));
              });
            }
          }
        } finally {
          await page.close();
        }
      });

      const findings: Check[] = [];
      if (screen.slug === 'overview') findings.push('heading');
      if (screen.slug === 'price-lists') findings.push('heading', 'rawEnums');
      if (screen.slug === 'returns') findings.push('utcTimes');
      const cases = Object.keys(checks) as Check[];

      test('viewport and theme matrix', () => {
        for (const view of matrix) {
          expect.soft(view.headings, `${view.variant}: exactly one H1`).toHaveLength(1);
          for (const check of cases) {
            if (!findings.includes(check)) checks[check](view, screen);
          }
        }
      });

      if (findings.includes('heading')) {
        // The overview and price-list H1s differ from their purchasing tab labels.
        test.fail('H1 matches the purchasing tab', () => {
          for (const view of matrix) checks.heading(view, screen);
        });
      }

      if (findings.includes('rawEnums')) {
        // The price-list help exposes raw pack-level enums.
        test.fail('does not show raw enums', () => {
          for (const view of matrix) checks.rawEnums(view, screen);
        });
      }
      if (findings.includes('utcTimes')) {
        // The returns follow-up queue renders its "As of" time in UTC.
        test.fail('does not show UTC times', () => {
          for (const view of matrix) checks.utcTimes(view, screen);
        });
      }
    });
  }
});

test.describe('seeded cashier', () => {
  let cashier: State;
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    cashier = await newSession(browser, PHARMACY_E2E.cashierEmail);
  });
  for (const screen of screens) {
    test(`${screen.slug} opens or shows standard no access`, async ({ browser }) => {
      const page = await browser.newPage({ baseURL: origin, storageState: cashier });
      try {
        const { errors } = observeErrors(page);
        const { main } = await open(page, screen, 'cashier');
        await expect(page.locator('h1')).toHaveCount(1);
        await expect(main).not.toContainText(loadError);
        expect(errors, 'No console errors, failed requests or HTTP errors').toEqual([]);
      } finally {
        await page.close();
      }
    });
  }
});
