import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { pharmacyE2eEnvironment } from './pharmacy-e2e-environment.js';

const args = process.argv.slice(2);
const screens = args[0] === '--screens';
if (screens) args.shift();
if (screens && process.env.STAGING_DEMO_SEED)
  throw new Error('Screen checks require a disposable seed.');
const env = pharmacyE2eEnvironment();
if (screens) {
  const target = new URL(env.DATABASE_URL!);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.search)
    throw new Error('Screen checks require local disposable PostgreSQL without URL overrides.');
}
const port = env.PLAYWRIGHT_PORT ?? '4331';
const prepareFirstSale = !screens && !env.PHARMACY_FIRST_SALE_INPUT;
if (prepareFirstSale) {
  env.PHARMACY_FIRST_SALE_INPUT = resolve('playwright-artifacts/pharmacy-first-sale/input.json');
  env.PHARMACY_FIRST_SALE_PLATFORM_ORIGIN = `http://admin.localhost:${port}`;
  env.PHARMACY_FIRST_SALE_TENANT_ORIGIN = `http://www.localhost:${port}`;
  env.PLAYWRIGHT_PORT = port;
  const admin = new URL(env.DATABASE_URL!);
  admin.searchParams.set('options', '-c app.is_platform_admin=true');
  env.PLAYWRIGHT_DATABASE_ADMIN_URL = admin.href;
}
const commands: Array<[string, string[]]> = [
  ['bunx', ['tsx', 'scripts/preflight-pharmacy-e2e.ts']],
  // Seeded twice on purpose, as the Agency lane does: the second pass proves
  // every write is a genuine upsert, so a re-run cannot leave the corpus
  // duplicated or the spec asserting against a stale row.
  ['bunx', ['tsx', 'scripts/seed-pharmacy-e2e.ts']],
  ['bunx', ['tsx', 'scripts/seed-pharmacy-e2e.ts']],
  ...(prepareFirstSale
    ? ([['bunx', ['tsx', 'scripts/prepare-pharmacy-first-sale.ts']]] as Array<[string, string[]]>)
    : []),
  [
    'bunx',
    [
      'playwright',
      'test',
      screens
        ? '--config=playwright.pharmacy-screens.config.ts'
        : '--config=playwright.pharmacy-counter.config.ts',
      ...args,
      ...(screens ? ['--workers=1'] : []),
    ],
  ],
];

// Screen discovery must not seed a database or start a server.
const steps = screens && args.includes('--list') ? commands.slice(-1) : commands;
for (const [command, commandArgs] of steps) {
  const result = spawnSync(command, commandArgs, { env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
