import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as retryDelay } from 'node:timers/promises';

import { Pool, type PoolClient } from 'pg';

import { browserUploadStore } from '../fixtures/upload-store';

export const customerName = 'Journey 24 Sample Customer';
export const branchData = [
  { key: 'main', name: 'Journey 24 Main', receipt: 24001, total: 12500, khata: 7850, stock: 30 },
  { key: 'annex', name: 'Journey 24 Annex', receipt: 24002, total: 22000, khata: 15300, stock: 60 },
] as const;

export const money = (minor: number) =>
  new Intl.NumberFormat('en-PK', { style: 'currency', currency: 'PKR' }).format(minor / 100);

export function journeyDatabase() {
  const url = new URL(process.env.PHARMACY_JOURNEY24_DATABASE_URL ?? '');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.port ||
    ['5432', '6432'].includes(url.port) ||
    !/(?:^|_)journey24_e2e$/.test(url.pathname.slice(1)) ||
    url.search ||
    url.hash
  ) {
    throw new Error('Journey 24 requires a dedicated loopback *_journey24_e2e database.');
  }
  return new Pool({ connectionString: url.href, max: 1 });
}

async function scoped<T>(pool: Pool, scope: string, use: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      `SELECT set_config('app.is_platform_admin', $1, true),
              set_config('app.current_organization_id', $2, true)`,
      [scope === 'platform' ? 'true' : 'false', scope === 'platform' ? '' : scope]
    );
    const value = await use(db);
    await db.query('COMMIT');
    return value;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function seedJourney(pool: Pool, appOrigin: string) {
  const {
    rows: [role],
  } = await pool.query(
    `SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
  );
  if (!role?.rolcanlogin || role.rolsuper || role.rolbypassrls) {
    throw new Error('Use the isolated database runtime login without superuser or RLS bypass.');
  }
  const localApp = new URL(appOrigin);
  if (localApp.protocol !== 'http:' || localApp.hostname !== '127.0.0.1' || !localApp.port) {
    throw new Error('Use the Journey 24 local app launcher.');
  }

  // Fresh workspace and opaque link per browser run, so retries cannot read stale requests.
  const organizationId = `journey24-${randomBytes(8).toString('hex')}`;
  const customerId = `${organizationId}-customer`;
  const branches = branchData.map((branch) => ({
    ...branch,
    id: `${organizationId}-${branch.key}`,
  }));
  const [main, annex] = branches;
  const actor = `${organizationId}-staff`;
  const medicine = `${organizationId}-item`;
  const presentation = `${medicine}-presentation`;
  const pack = `${medicine}-pack`;
  const batch = `${medicine}-batch`;
  const patientId = `${organizationId}-patient`;
  const linkId = `${organizationId}-link`;
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
  const token = `pcl_0${Array.from(randomBytes(25), (byte) => alphabet[byte % 32]).join('')}`;

  await scoped(pool, 'platform', async (db) => {
    await db.query(
      `INSERT INTO platform_modules (id, key, name, category, band, vertical, "updatedAt")
       VALUES ('journey24-counter-module', 'pharmacy-counter', 'Pharmacy counter',
               'Pharmacy', 'VERTICAL_CORE', 'PHARMACY', now()) ON CONFLICT (key) DO NOTHING`
    );
    await db.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status,
                                  timezone, currency, "isDemo", "updatedAt")
       VALUES ($1, $1, 'Journey 24 Synthetic Pharmacy', 'Journey 24 Synthetic Pharmacy',
               'PHARMACY', 'ACTIVE', 'Asia/Karachi', 'PKR', true, now())`,
      [organizationId]
    );
    await db.query(
      `INSERT INTO organization_modules (id, "organizationId", "moduleId", "updatedAt")
       SELECT $1 || '-module', $1, id, now() FROM platform_modules WHERE key = 'pharmacy-counter'`,
      [organizationId]
    );
  });

  await scoped(pool, organizationId, async (db) => {
    await db.query(
      `INSERT INTO organization_departments (id, key, name, "updatedAt")
       VALUES ($1 || '-department', 'RETAIL', 'Retail', now())`,
      [organizationId]
    );
    await db.query(
      `INSERT INTO users (id, name, email, department, title, "updatedAt")
       VALUES ($1, 'Journey 24 Sample Staff', $2, 'RETAIL', 'Staff', now())`,
      [actor, `${organizationId}@example.test`]
    );
    await db.query(
      `INSERT INTO pharmacy_patients (id, "displayName", phone, "updatedAt")
       VALUES ($1, $2, '+12025550124', now())`,
      [patientId, customerName]
    );
    await db.query(
      `INSERT INTO pharmacy_customers (id, "patientId", "displayName", "updatedAt")
       VALUES ($1, $2, $3, now())`,
      [customerId, patientId, customerName]
    );
    await db.query(
      `INSERT INTO pharmacy_medicines (id, "productName", "productFamily", "updatedAt")
       VALUES ($1, 'Journey 24 Synthetic Item', 'FRONT_SHOP', now())`,
      [medicine]
    );
    await db.query(
      `INSERT INTO pharmacy_presentations (id, "medicineId", presentation, "updatedAt")
       VALUES ($1, $2, 'Synthetic pack', now())`,
      [presentation, medicine]
    );
    await db.query(
      `INSERT INTO pharmacy_pack_levels
         (id, "presentationId", "versionGroupId", version, level, "unitsPerParent", "effectiveFrom")
       VALUES ($1, $2, $1, 1, 'BOX', 1, now() - interval '1 day')`,
      [pack, presentation]
    );
    await db.query(
      `INSERT INTO pharmacy_manufacturing_batches
         (id, "medicineId", "batchNumber", "expiresAt", "updatedAt")
       VALUES ($1, $2, 'SYNTHETIC-24', now() + interval '1 year', now())`,
      [batch, medicine]
    );

    for (const branch of branches) {
      await db.query("SELECT set_config('app.current_branch_id', $1, true)", [branch.id]);
      const location = `${branch.id}-store`;
      const lot = `${branch.id}-lot`;
      const sale = `${branch.id}-sale`;
      const account = `${branch.id}-account`;
      await db.query(
        `INSERT INTO pharmacy_branches
           (id, code, name, "addressLine", city, "provinceCode", "updatedAt")
         VALUES ($1, $2, $3, 'Synthetic test address', 'Lahore', 'PB', now())`,
        [branch.id, branch.key.toUpperCase(), branch.name]
      );
      await db.query(
        `INSERT INTO pharmacy_stock_locations (id, "branchId", code, name, kind, "updatedAt")
         VALUES ($1, $2, 'STORE', 'Synthetic stockroom', 'STORE', now())`,
        [location, branch.id]
      );
      await db.query(
        `INSERT INTO pharmacy_inventory_lots
           (id, "branchId", "manufacturingBatchId", "packLevelId", "unitsPerPack",
            "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
            "receivedAt", "updatedAt")
         VALUES ($1, $2, $3, $4, 1, 'Synthetic supplier', $1, 5000, 25000, now(), now())`,
        [lot, branch.id, batch, pack]
      );
      // Write a receipt movement, never the protected stock balance projection.
      await db.query(
        `INSERT INTO pharmacy_stock_movements
           (id, "branchId", "inventoryLotId", "stockLocationId", kind, disposition,
            "quantityUnits", "sealedPackDelta", "actorId", "idempotencyKey")
         VALUES ($1 || '-received', $2, $1, $3, 'RECEIPT', 'AVAILABLE', $4, $4, $5, $1)`,
        [lot, branch.id, location, branch.stock, actor]
      );
      await db.query(
        `INSERT INTO pharmacy_sales
           (id, "branchId", status, "createdByUserId", "completedAt", "receiptNumber",
            "customerId", "businessDate", "updatedAt")
         VALUES ($1, $2, 'COMPLETED', $3, now(), $4, $5, current_date, now())`,
        [sale, branch.id, actor, branch.receipt, customerId]
      );
      await db.query(
        `INSERT INTO pharmacy_sale_lines
           (id, "branchId", "saleId", "medicineId", "presentationId", "packLevelId", "saleUnit",
            quantity, "canonicalUnitsPerSaleUnit", "canonicalUnits", "unitPriceMinor",
            "grossMinor", "proRataCeilingMinor", "unitCostMinor", "idempotencyKey")
         VALUES ($1 || '-line', $2, $1, $3, $4, $5, 'PACK', 1, 1, 1, $6, $6, $6, 5000, $1)`,
        [sale, branch.id, medicine, presentation, pack, branch.total]
      );
      await db.query(
        `INSERT INTO pharmacy_family_accounts
           (id, "branchId", "payerCustomerId", "displayName", "creditLimitMinor", "updatedAt")
         VALUES ($1, $2, $3, $4, 50000, now())`,
        [account, branch.id, customerId, `${branch.name} Family Khata`]
      );
      await db.query(
        `INSERT INTO pharmacy_family_members (id, "branchId", "familyAccountId", "customerId")
         VALUES ($1 || '-member', $2, $1, $3)`,
        [account, branch.id, customerId]
      );
      await db.query(
        `INSERT INTO pharmacy_khata_events
           (id, "branchId", "familyAccountId", "memberId", kind, "amountMinor", "actorId", "dueAt")
         VALUES ($1 || '-charge', $2, $1, $1 || '-member', 'CHARGE', $3, $4, now() + interval '7 days')`,
        [account, branch.id, branch.khata, actor]
      );
    }

    await db.query("SELECT set_config('app.current_branch_id', $1, true)", [main.id]);
    await db.query(
      `INSERT INTO pharmacy_customer_portal_links
         (id, "branchId", "customerId", "tokenHash", "createdByUserId", "expiresAt")
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 day')`,
      [linkId, main.id, customerId, createHash('sha256').update(token).digest('hex'), actor]
    );
  });

  localApp.hostname = `${organizationId}.localhost`;
  return { organizationId, customerId, linkId, main, annex, origin: localApp.origin, token };
}

export type Journey = Awaited<ReturnType<typeof seedJourney>>;

export function ledgerState(pool: Pool, journey: Journey) {
  return scoped(pool, journey.organizationId, async (db) => {
    const balances = [];
    for (const { id } of [journey.main, journey.annex]) {
      await db.query("SELECT set_config('app.current_branch_id', $1, true)", [id]);
      const stock = await db.query(
        `SELECT "onHandUnits", "sealedPacks", "looseUnits", disposition
         FROM pharmacy_stock_balances WHERE "branchId" = $1 ORDER BY "inventoryLotId", disposition`,
        [id]
      );
      const movement = await db.query(
        `SELECT id FROM pharmacy_stock_movements WHERE "branchId" = $1 ORDER BY id`,
        [id]
      );
      const khata = await db.query(
        `SELECT "amountMinor", kind FROM pharmacy_khata_events WHERE "branchId" = $1 ORDER BY id`,
        [id]
      );
      const monetary = await db.query(
        `SELECT (SELECT count(*)::int FROM pharmacy_sales WHERE "branchId" = $1) AS sales,
                (SELECT count(*)::int FROM pharmacy_tenders WHERE "branchId" = $1) AS tenders,
                (SELECT count(*)::int FROM pharmacy_refunds WHERE "branchId" = $1) AS refunds,
                (SELECT count(*)::int FROM pharmacy_journal_vouchers WHERE "branchId" = $1) AS vouchers`,
        [id]
      );
      balances.push({
        branchId: id,
        stock: stock.rows,
        movements: movement.rowCount,
        khata: khata.rows,
        monetary: monetary.rows[0],
      });
    }
    return balances;
  });
}

export function portalState(pool: Pool, journey: Journey) {
  return scoped(pool, journey.organizationId, async (db) => {
    const requests = await db.query(
      `SELECT id, "branchId", "customerId", kind, status, note, "prescriptionFileRef",
              "amountMinor", "decidedAt"
       FROM pharmacy_customer_portal_requests ORDER BY id`
    );
    const sessions = await db.query(
      `SELECT "branchId", "customerId", "linkId", ("revokedAt" IS NOT NULL) AS revoked
       FROM pharmacy_customer_portal_sessions ORDER BY id`
    );
    const {
      rows: [link],
    } = await db.query(
      `SELECT "otpFailedAttempts", ("otpHash" IS NULL) AS "codeConsumed"
       FROM pharmacy_customer_portal_links WHERE id = $1`,
      [journey.linkId]
    );
    return { requests: requests.rows, sessions: sessions.rows, link };
  });
}

export async function storedPhoto(journey: Journey, fileRef: string) {
  const id = /^\/api\/pharmacy\/prescription-files\?id=([0-9a-f-]{36})$/.exec(fileRef)?.[1];
  if (!id) throw new Error('Expected a private prescription file reference.');
  const port = Number(new URL(journey.origin).port);
  const mockOrigin = new URL(browserUploadStore(port).server.url).origin;
  const response = await fetch(
    `${mockOrigin}/browser-evidence/${journey.organizationId}/pharmacy-prescriptions/${id}.json`
  );
  if (!response.ok) throw new Error(`The local upload store returned ${response.status}.`);
  return response.json();
}

export function requestAudit(pool: Pool, journey: Journey, requestId: string) {
  return scoped(pool, journey.organizationId, async (db) => {
    const result = await db.query(
      `SELECT "targetId", operation, outcome FROM audit_logs WHERE "targetId" = $1`,
      [requestId]
    );
    return result.rows;
  });
}

export async function logPosition() {
  const log = await open(process.env.PHARMACY_JOURNEY24_OTP_LOG!, 'r');
  try {
    return (await log.stat()).size;
  } finally {
    await log.close();
  }
}

export async function deliveredCode(position: number) {
  const tail = (await readFile(process.env.PHARMACY_JOURNEY24_OTP_LOG!)).subarray(position);
  const lines = [...tail.toString().matchAll(/^Synthetic portal code: (\d{6})\r?$/gm)];
  // The runner serializes the browser projects. Only one delivery can occur after this mark.
  if (lines.length > 1) throw new Error('Expected only one local synthetic code delivery.');
  return lines[0]?.[1];
}

/*
 * Run from the repo root with a fully migrated disposable local database and a
 * NOSUPERUSER/NOBYPASSRLS login:
 *
 * PHARMACY_JOURNEY24_DATABASE_URL=postgresql://… bunx tsx \
 *   tests/e2e/journeys/pharmacy-journey-24-fixture.ts
 *
 * Extra arguments go to Playwright. The launcher owns the local Next app and
 * the established browser upload mock. It never connects to a live provider.
 */
async function runLocalJourney() {
  const pool = journeyDatabase();
  const databaseUrl = process.env.PHARMACY_JOURNEY24_DATABASE_URL!;
  await pool.end();
  const port = Number(process.env.PLAYWRIGHT_PORT ?? 4424);
  if (!Number.isInteger(port) || port < 1024 || port >= 65535)
    throw new Error('Use two dedicated local app and storage ports.');
  if (['.env', '.env.local', '.env.development', '.env.development.local'].some(existsSync))
    throw new Error('Use an isolated checkout without app dotenv files.');

  const temp = await mkdtemp(path.join(tmpdir(), 'pharmacy-journey-24-'));
  const otpLog = path.join(temp, 'app.log');
  const log = await open(otpLog, 'wx', 0o600);
  const uploadStore = browserUploadStore(port);
  const workers: ChildProcess[] = [];
  const completed = (child: ChildProcess) =>
    new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (status) => resolve(status ?? 1));
    });
  const origin = `http://127.0.0.1:${port}`;
  const ready = async (url: string, child: ChildProcess) => {
    const until = Date.now() + 90_000;
    while (Date.now() < until && child.exitCode === null && child.signalCode === null) {
      if ((await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null))?.ok) return;
      await retryDelay(250);
    }
    throw new Error('The isolated local service did not become ready.');
  };

  try {
    const upload = spawn(`exec ${uploadStore.server.command}`, {
      shell: true,
      cwd: uploadStore.server.cwd,
      stdio: ['ignore', log.fd, log.fd],
    });
    workers.push(upload);
    await ready(uploadStore.server.url, upload);

    const app = spawn(
      process.execPath,
      ['node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', String(port)],
      {
        stdio: ['ignore', log.fd, log.fd],
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'development',
          NEXT_TELEMETRY_DISABLED: '1',
          DEPLOY_ENV: 'local',
          AUTH_SECRET: randomBytes(32).toString('hex'),
          AUTH_TRUST_HOST: 'true',
          DATABASE_URL: databaseUrl,
          PLATFORM_BASE_DOMAIN: 'localhost',
          PHARMACY_WHATSAPP_PROVIDER: 'mock',
          PHARMACY_PORTAL_LOG_SYNTHETIC_CODES: '1',
          ...uploadStore.env,
        },
      }
    );
    workers.push(app);
    await ready(`${origin}/my-pharmacy`, app);

    const playwright = spawn(
      process.execPath,
      [
        'node_modules/@playwright/test/cli.js',
        'test',
        'tests/e2e/journeys/pharmacy-journey-24.spec.ts',
        '--workers=1',
        ...process.argv.slice(2),
      ],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          PLAYWRIGHT_BASE_URL: origin,
          PHARMACY_JOURNEY24_OTP_LOG: otpLog,
        },
      }
    );
    workers.push(playwright);
    process.exitCode = await completed(playwright);
    if (process.exitCode !== 0) {
      const output = (await readFile(otpLog, 'utf8')).replace(
        /Synthetic portal code: \d{6}/g,
        'Synthetic portal code: [redacted]'
      );
      console.error(output.split('\n').slice(-45).join('\n'));
    }
  } finally {
    for (const child of workers.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const stopped = completed(child);
      child.kill();
      await stopped;
    }
    await log.close();
    await rm(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  void runLocalJourney().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
