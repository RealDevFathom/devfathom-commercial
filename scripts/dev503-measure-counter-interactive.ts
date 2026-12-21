/**
 * DEV-503: local measurement of when the pharmacy counter becomes usable.
 * Every figure it prints is local, synthetic data, not staging.
 *
 * Same environment and guard as scripts/dev503-measure-page-loads.ts (see
 * docs/qa/dev-503/performance.md): a production build (`next start`), headless Chromium,
 * the guarded pharmacy E2E database seeded by scripts/seed-pharmacy-e2e.ts and
 * scripts/dev503-synthetic-medicines.ts.
 *
 *   PHARMACY_E2E=1 PHARMACY_E2E_DATABASE_URL=… DATABASE_URL=<same> \
 *   PHARMACY_E2E_ADMIN_EMAIL=… PHARMACY_E2E_ADMIN_PASSWORD=… AUTH_SECRET=<local value> \
 *   bunx tsx scripts/dev503-measure-counter-interactive.ts <label> <built-checkout> <port> <runs> <out.json>
 *
 * One set-up pass signs in, opens the cash drawer for this counter device and puts one line
 * on the bill, then keeps that browser storage (the counter device id and the open-bill
 * record). Every measured load starts from that storage with an empty HTTP cache, like a
 * cashier coming back to a counter that already has an open drawer and an open bill.
 *
 * Per load, milliseconds from navigation start:
 *   fcp     first contentful paint (the loading skeleton counts);
 *   lcp     last largest-contentful-paint entry;
 *   real    the real counter layout (`[data-counter-console]`) is in the page;
 *   typing  the medicine search box is on screen, enabled, hydrated by React, and focused;
 *   pay     the "Take payment" button is enabled and hydrated (a sale could be completed);
 * and every `/api/trpc` request: when it started, when its response ended, which procedures.
 *
 * Two modes, <runs> loads each: `cold` (a fresh `next start`, first request after Ready) and
 * `started` (one server, idle 10 s, primed by two loads, a new browser context per load).
 * The loaded counter's own queries are then replayed one at a time (5 runs each, in the
 * page) so each query's server time is known without its batch neighbours.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';

import { chromium, type Browser, type BrowserContext } from '@playwright/test';

import { PHARMACY_E2E } from '../tests/e2e/pharmacy-counter-fixture';
import { dev503MeasurementEnvironment } from './dev503-local-database';

const env = dev503MeasurementEnvironment();
const [label = 'run', checkout = '.', portArg = '4400', runsArg = '5', outJson = 'counter.json'] =
  process.argv.slice(2);
const port = Number(portArg);
const runs = Number(runsArg);
const origin = `http://127.0.0.1:${port}`;
if (!env.AUTH_SECRET) throw new Error('AUTH_SECRET is required (any local value).');

type Request = { procedures: string[]; start: number; end: number };
type Sample = {
  fcp: number;
  lcp: number;
  real: number;
  typing: number;
  pay: number;
  requests: Request[];
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const portBusy = () =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
  });
const expectedNext = (
  JSON.parse(readFileSync(`${checkout}/node_modules/next/package.json`, 'utf8')) as {
    version: string;
  }
).version;

const liveServers = new Set<ChildProcess>();

async function startServer() {
  if (await portBusy()) throw new Error(`Port ${port} is already in use.`);
  const child = spawn(
    'bunx',
    ['next', 'start', '--port', String(port), '--hostname', '127.0.0.1'],
    {
      cwd: checkout,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...env,
        NODE_ENV: 'production',
        AUTH_TRUST_HOST: 'true',
        AUTH_URL: origin,
        SHARED_APP_HOSTS: '127.0.0.1,www.localhost',
        PLATFORM_BASE_DOMAIN: 'localhost',
        TRUSTED_PROXY_HOPS: '1',
      },
    }
  );
  liveServers.add(child);
  let log = '';
  child.stdout?.on('data', (chunk) => (log += chunk));
  child.stderr?.on('data', (chunk) => (log += chunk));
  try {
    for (let i = 0; i < 600; i++) {
      if (/Ready in/.test(log)) {
        const version = /Next\.js (\d+\.\d+\.\d+)/.exec(log)?.[1];
        if (version !== expectedNext)
          throw new Error(`Expected Next.js ${expectedNext}, got ${version}`);
        return child;
      }
      if (child.exitCode !== null) throw new Error(`next start exited:\n${log}`);
      await sleep(100);
    }
    throw new Error(`next start did not become ready:\n${log}`);
  } catch (error) {
    await stopServer(child);
    throw error;
  }
}

async function stopServer(child: ChildProcess) {
  liveServers.delete(child);
  try {
    process.kill(-child.pid!, 'SIGTERM');
  } catch {}
  for (let i = 0; i < 100 && (await portBusy()); i++) {
    if (i === 25) spawnSync('pkill', ['-f', 'next-server']);
    await sleep(200);
  }
  if (await portBusy()) throw new Error('The server did not stop.');
}

async function signIn(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${origin}/login`);
  const password = page.getByRole('textbox', { name: 'Password' });
  for (let i = 0; i < 50 && (await password.getAttribute('type')) !== 'text'; i++) {
    await page
      .getByRole('button', { name: 'Show password' })
      .click()
      .catch(() => {});
    await sleep(200);
  }
  await page.getByLabel('Email').fill(env.PHARMACY_E2E_ADMIN_EMAIL!);
  await password.fill(env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const chooser = page.getByText('Choose a workspace', { exact: true });
  if (await chooser.isVisible({ timeout: 8000 }).catch(() => false))
    await page.getByRole('button', { name: /Fathom Pharmacy E2E/i }).click();
  await page.waitForURL(/\/(dashboard|pharmacy)/, { timeout: 60_000 });
  return { context, page };
}

/** Opens the drawer for this counter device and leaves one line on the open bill. */
async function prepareCounter(browser: Browser) {
  const { context, page } = await signIn(browser);
  await page.goto(`${origin}/pharmacy/counter`);
  const cash = page.getByLabel('Opening cash', { exact: true });
  await cash.waitFor({ timeout: 60_000 });
  if ((await cash.getAttribute('readonly')) === null) await cash.fill('0');
  await page.getByRole('button', { name: 'Open cash drawer' }).click();
  const search = page.getByLabel('Scan or search');
  await search.waitFor({ timeout: 30_000 });
  await search.fill(PHARMACY_E2E.medicines.otc.brandName);
  const row = page.locator('[aria-pressed="true"]').first();
  await row.waitFor({ timeout: 30_000 });
  await search.press('Enter');
  await page.getByRole('table', { name: 'Cart lines' }).waitFor({ timeout: 30_000 });
  const pay = page.getByRole('button', { name: /^Take payment/ }).first();
  for (let i = 0; i < 100 && !(await pay.isEnabled()); i++) await sleep(100);
  if (!(await pay.isEnabled())) throw new Error('Set-up bill never became payable.');
  await sleep(500); // let the open-bill record reach localStorage
  const state = await context.storageState();
  await context.close();
  return state;
}

async function measure(context: BrowserContext): Promise<Sample> {
  const page = await context.newPage();
  const requests: Request[] = [];
  page.on('requestfinished', async (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/trpc/')) return;
    const timing = request.timing();
    requests.push({
      procedures: decodeURIComponent(url.pathname.slice('/api/trpc/'.length)).split(','),
      start: timing.startTime,
      end: timing.responseEnd,
    });
  });
  // A string, not a function: tsx's name-keeping helper does not exist in the page.
  await page.addInitScript(`(() => {
    const w = window;
    w.__lcp = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__lcp = entry.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
    const hydrated = (element) =>
      !!element && Object.keys(element).some((key) => key.startsWith('__reactProps$'));
    const tick = () => {
      const now = performance.now();
      if (w.__real === undefined && document.querySelector('[data-counter-console]')) w.__real = now;
      const search = document.getElementById('counter-search');
      if (
        w.__typing === undefined &&
        hydrated(search) &&
        !search.disabled &&
        !search.readOnly &&
        document.activeElement === search
      )
        w.__typing = now;
      if (w.__pay === undefined) {
        const pay = Array.from(document.querySelectorAll('button')).find(
          (button) =>
            button.textContent.trim().startsWith('Take payment') && !button.closest('[role="dialog"]')
        );
        if (hydrated(pay) && !pay.disabled) w.__pay = now;
      }
      if (w.__pay === undefined || w.__typing === undefined) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })();`);
  await page.goto(`${origin}/pharmacy/counter`, { waitUntil: 'commit', timeout: 120_000 });
  await page.waitForFunction(
    () => {
      const w = window as unknown as { __typing?: number; __pay?: number };
      return w.__typing !== undefined && w.__pay !== undefined;
    },
    undefined,
    { polling: 100, timeout: 120_000 }
  );
  // Typing really lands in the box, not only the DOM state.
  await page.keyboard.type('para');
  const typed = await page.getByLabel('Scan or search').inputValue();
  if (typed !== 'para') throw new Error(`The search box did not take typing: "${typed}"`);
  await sleep(1500);
  const sample = await page.evaluate(() => {
    const w = window as unknown as {
      __lcp: number;
      __real: number;
      __typing: number;
      __pay: number;
    };
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0;
    return { fcp, lcp: w.__lcp, real: w.__real, typing: w.__typing, pay: w.__pay };
  });
  await page.close();
  return { ...sample, requests };
}

/** Each query the loaded counter sent, replayed alone, timed in the page. */
async function replayQueries(context: BrowserContext) {
  const page = await context.newPage();
  const seen = new Map<string, string>();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/trpc/') || request.method() !== 'GET') return;
    const names = decodeURIComponent(url.pathname.slice('/api/trpc/'.length)).split(',');
    const input = JSON.parse(url.searchParams.get('input') ?? '{}') as Record<string, unknown>;
    names.forEach((name, index) => {
      const own = input[String(index)];
      if (!seen.has(name))
        seen.set(name, own === undefined ? '' : encodeURIComponent(JSON.stringify(own)));
    });
  });
  await page.goto(`${origin}/pharmacy/counter`, { waitUntil: 'load' });
  await page.getByLabel('Scan or search').waitFor({ timeout: 60_000 });
  await sleep(3000);
  const timings: Record<string, number[]> = {};
  for (const [name, input] of seen) {
    timings[name] = await page.evaluate(
      async ([procedure, query]) => {
        const out: number[] = [];
        for (let i = 0; i < 5; i++) {
          const t0 = performance.now();
          await fetch(
            `/api/trpc/${procedure}?batch=1&input=${query ? `${encodeURIComponent('{"0":')}${query}${encodeURIComponent('}')}` : encodeURIComponent('{}')}`
          ).then((r) => r.text());
          out.push(performance.now() - t0);
        }
        return out;
      },
      [name, input] as const
    );
  }
  await page.close();
  return timings;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const summarise = (samples: Sample[]) =>
  Object.fromEntries(
    (['fcp', 'lcp', 'real', 'typing', 'pay'] as const).map((key) => {
      const values = samples.map((sample) => sample[key]);
      return [
        key,
        {
          median: Math.round(median(values)),
          min: Math.round(Math.min(...values)),
          max: Math.round(Math.max(...values)),
        },
      ];
    })
  );

async function main() {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  let server = await startServer();
  // Set-up creates an open bill, so a second pass would change the database the first one was
  // measured on. DEV503_STORAGE_STATE keeps the first pass's browser storage for later runs.
  const statePath = process.env.DEV503_STORAGE_STATE;
  const state =
    statePath && existsSync(statePath)
      ? JSON.parse(readFileSync(statePath, 'utf8'))
      : await prepareCounter(browser);
  if (statePath && !existsSync(statePath)) writeFileSync(statePath, JSON.stringify(state));
  await stopServer(server);

  const cold: Sample[] = [];
  for (let i = 0; i < runs; i++) {
    server = await startServer();
    const context = await browser.newContext({ storageState: state });
    cold.push(await measure(context));
    await context.close();
    await stopServer(server);
  }

  server = await startServer();
  await sleep(10_000);
  const primer = await browser.newContext({ storageState: state });
  for (let i = 0; i < 2; i++) await measure(primer);
  await primer.close();
  const started: Sample[] = [];
  for (let i = 0; i < runs; i++) {
    const context = await browser.newContext({ storageState: state });
    started.push(await measure(context));
    await context.close();
  }
  const replayContext = await browser.newContext({ storageState: state });
  const queryTimings = await replayQueries(replayContext);
  await replayContext.close();
  await stopServer(server);
  await browser.close();

  const report = {
    label,
    note: 'local, synthetic data, not staging',
    next: expectedNext,
    runs,
    summary: { cold: summarise(cold), started: summarise(started) },
    queryMedianMs: Object.fromEntries(
      Object.entries(queryTimings).map(([name, values]) => [name, Math.round(median(values))])
    ),
    results: { cold, started },
    queryTimings,
  };
  writeFileSync(outJson, JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({ label, summary: report.summary, queryMedianMs: report.queryMedianMs }, null, 1)
  );
}

main().then(
  () => process.exit(0),
  async (error: unknown) => {
    console.error(error);
    for (const child of [...liveServers]) await stopServer(child).catch(() => undefined);
    process.exit(1);
  }
);
