import { randomUUID } from 'node:crypto';
import { expect as playwrightExpect, test, type Page } from '@playwright/test';

import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  actor,
  branch,
  organizationId,
  seedJourney,
  shelf,
  subjectFor,
  withJourneyDb,
} from './pharmacy-journey-19.fixture';

const expect = playwrightExpect.configure({ timeout: 20_000 });
const inventoryPath = `/pharmacy/inventory?branch=${branch.id}`;
const counterPath = `/pharmacy/counter?branchId=${branch.id}`;
const releaseButton = 'Release manual hold';
const inventoryRefusal =
  'The rest is held by pharmacy safety, and only someone with the safety permission can release it.';

test.describe('Pharmacy journey 19 — quarantine and release', () => {
  // The general Playwright config also runs in non-pharmacy lanes. Those lanes
  // do not have this disposable synthetic seed and must never use their databases here.
  test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the local pharmacy E2E seed.');
  test.describe.configure({ timeout: 120_000 });
  test.use({ serviceWorkers: 'block', navigationTimeout: 60_000, actionTimeout: 25_000 });

  test.beforeEach(async ({ page, baseURL, browserName, isMobile }) => {
    if (!baseURL || new URL(baseURL).hostname !== '127.0.0.1')
      throw new Error('Journey 19 only runs against the local app at a loopback URL.');
    expect(browserName).toBe('chromium');
    await page.setViewportSize(
      isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 }
    );
    const origin = new URL(baseURL).origin;
    await page
      .context()
      .route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      );
  });

  test('a safety officer can place a manual safety hold from stock', async ({ page }) => {
    const subject = subjectFor('placement');
    const lotId = await seedJourney('placement');
    const reason = `Journey 19 manual safety review ${randomUUID()}`;
    await signIn(page, actor.safety.email, `/pharmacy/inventory/expiry?branch=${branch.id}`);
    await expect(
      page.getByRole('heading', { name: 'Expiry board', exact: true, level: 1 })
    ).toBeVisible();
    const lot = page.getByRole('article', { name: new RegExp(subject.batchNumber) });
    await expect(lot.getByRole('heading', { name: new RegExp(shelf.name) })).toBeVisible();
    await lot.getByLabel('Quarantine units').fill(String(subject.unitsPerPack));
    await lot.getByLabel('Quarantine reason').fill(reason);
    await lot.getByRole('button', { name: 'Quarantine units' }).click();
    await expect(page).toHaveURL(/[?&]kind=(?:success|error)(?:&|$)/);

    const permissionDenied = 'You do not have permission for this action.';
    if (new URL(page.url()).searchParams.get('notice') === permissionDenied) {
      await expect(page.getByRole('alert').filter({ hasText: permissionDenied })).toBeVisible();
      await expect(holdEntries(lotId, reason)).resolves.toEqual([]);
      // Develop's Expiry board calls the inventory-only quarantineExpiring
      // procedure. Even its successful path places an inventory, not a safety, hold.
      test.fail();
    }
    await expect(
      page.getByRole('status').filter({ hasText: /ledger now holds them out of sale/ })
    ).toBeVisible({ timeout: 3_000 });
    await expect(holdEntries(lotId, reason)).resolves.toMatchObject([
      {
        actorId: actor.safety.id,
        authority: 'SAFETY',
        origin: 'MANUAL',
        quantityUnits: subject.unitsPerPack,
      },
    ]);
  });

  test('counter and inventory both refuse held units, then safety releases only its hold', async ({
    page,
    context,
    isMobile,
  }) => {
    const variant = isMobile ? 'mobile' : 'desktop';
    const subject = subjectFor(variant);
    const units = subject.unitsPerPack;
    const lotId = await seedJourney(variant);
    const refusalReason = `Journey 19 inspection request ${randomUUID()}`;
    const clearance = `Journey 19 packaging checked ${randomUUID()}`;
    const held = await stock(lotId, subject.batchId, subject.batchNumber);
    expect(held).toEqual({
      available: 0,
      quarantined: units * 2,
      otherBranch: subject.onHandUnits,
    });
    await expect(holdEntries(lotId, 'Synthetic packaging review')).resolves.toContainEqual(
      expect.objectContaining({
        actorId: actor.safety.id,
        authority: 'SAFETY',
        origin: 'MANUAL',
        quantityUnits: units,
      })
    );

    await signIn(page, PHARMACY_E2E.cashierEmail, counterPath);
    await expect(page.getByRole('heading', { name: 'Counter', level: 1 })).toBeVisible();
    await expect(page.getByLabel('Branch', { exact: true })).toHaveValue(branch.id);
    const openingCash = page.getByLabel('Opening cash', { exact: true });
    await expect(openingCash).toBeEnabled();
    if (await openingCash.isEditable()) await openingCash.fill('0');
    await expect(openingCash).toHaveValue('0');
    await page.getByRole('button', { name: 'Open drawer' }).click();
    await expect(
      page.getByText('Cash drawer opened for this counter.', { exact: true })
    ).toBeVisible();
    const counterLine = await stageCounterLine(page, subject.counterName);
    await expect(
      counterLine.getByText(/None of the stock here can be sold right now \(quarantined\)/i)
    ).toBeVisible();
    await expect(counterLine.getByRole('button', { name: /^Add to cart/ })).toBeDisabled();
    await expect(
      page.getByRole('table', { name: 'Cart lines' }).getByText(subject.name)
    ).toHaveCount(0);
    const noMoney = {
      completedSales: 0,
      tenders: 0,
      tenderMinor: 0,
      drawerMovements: 0,
      drawerMinor: 0,
    };
    await expect(money()).resolves.toEqual(noMoney);
    await expect(stock(lotId, subject.batchId, subject.batchNumber)).resolves.toEqual(held);

    // Clear the authenticated browser state before signing in as the next real user.
    await context.clearCookies();
    await signIn(page, actor.inventory.email, inventoryPath);
    const inventoryHold = heldPosition(page, subject.batchNumber);
    await expect(
      inventoryHold.getByText(`Safety hold · ${units} units ·`, { exact: false })
    ).toContainText(actor.safety.name);
    await expect(inventoryHold).toContainText(
      `You can release ${units} units. The safety hold can be released only by someone with the safety permission.`
    );
    await release(page, lotId, units * 2, refusalReason);
    await expect(page.getByRole('alert').filter({ hasText: inventoryRefusal })).toBeVisible();
    await expect(stock(lotId, subject.batchId, subject.batchNumber)).resolves.toEqual(held);
    await expect(holdEntries(lotId, refusalReason)).resolves.toEqual([]);
    await expect(actionAudit('releaseQuarantinedPart', lotId, refusalReason)).resolves.toEqual([
      { actorId: actor.inventory.id, outcome: 'FAILURE', source: 'TRPC', units: units * 2 },
    ]);

    await context.clearCookies();
    await signIn(page, actor.safety.email, inventoryPath);
    await expect(heldPosition(page, subject.batchNumber).getByText(/Safety hold/)).toBeVisible();
    await release(page, lotId, units, clearance);
    await expect(
      page.getByRole('status').filter({ hasText: 'Inventory action completed.' })
    ).toBeVisible();
    await expect(heldPosition(page, subject.batchNumber).getByText(/Safety hold/)).toHaveCount(0);
    await expect(
      heldPosition(page, subject.batchNumber).getByText(`Inventory hold · ${units} units ·`, {
        exact: false,
      })
    ).toBeVisible();

    await context.clearCookies();
    await signIn(page, PHARMACY_E2E.cashierEmail, counterPath);
    const clearedLine = await stageCounterLine(page, subject.counterName);
    await expect(clearedLine).toContainText(subject.batchNumber);
    await clearedLine.getByRole('radio', { name: new RegExp(`of ${units}\\b`) }).click();
    // Do not charge a customer. The restored batch is offered for addition,
    // while the independent inventory hold still keeps the other pack out of sale.
    await expect(clearedLine.getByRole('button', { name: /^Add to cart/ })).toBeEnabled();
    await expect(stock(lotId, subject.batchId, subject.batchNumber)).resolves.toEqual({
      available: units,
      quarantined: units,
      otherBranch: subject.onHandUnits,
    });
    await expect(money()).resolves.toEqual(noMoney);
    await expect(holdEntries(lotId, clearance)).resolves.toEqual([
      {
        actorId: actor.safety.id,
        authority: 'SAFETY',
        origin: 'RELEASE',
        quantityUnits: -units,
        disposition: 'QUARANTINE',
        movementUnits: -units,
        reason: clearance,
      },
    ]);
    await expect(actionAudit('releaseSafetyQuarantine', lotId, clearance)).resolves.toEqual([
      { actorId: actor.safety.id, outcome: 'SUCCESS', source: 'TRPC', units },
    ]);
  });
});

async function signIn(page: Page, email: string, destination: string) {
  await page.goto(`/login?${new URLSearchParams({ callbackUrl: destination })}`);
  const password = page.locator('input[name="password"]');
  // The reveal action makes hydration observable before submitting the real form.
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password')
      await page.getByRole('button', { name: 'Show password' }).click();
    await expect(password).toHaveAttribute('type', 'text', { timeout: 750 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Hide password' }).click();
  await page.getByLabel('Email').fill(email);
  await password.fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(new URL(destination, page.url()).href, { timeout: 45_000 });
}

async function stageCounterLine(page: Page, name: string) {
  await page.getByLabel('Scan or search').fill(name);
  await page
    .getByRole('list', { name: 'Search results' })
    .getByRole('button', { name: `Quantity or batch first: ${name}`, exact: true })
    .click();
  const nextLine = page.getByRole('region', { name: 'Next line' });
  await expect(nextLine).toContainText(name);
  return nextLine;
}

function heldPosition(page: Page, batchNumber: string) {
  return page.getByRole('listitem').filter({ hasText: batchNumber });
}

async function release(page: Page, lotId: string, units: number, reason: string) {
  const form = page
    .locator('form')
    .filter({ has: page.getByRole('button', { name: releaseButton }) });
  await chooseSelectField(
    form.getByRole('combobox', { name: 'Manually held stock' }),
    `${lotId}:${shelf.id}`
  );
  await form.getByLabel('Units', { exact: true }).fill(String(units));
  await form.getByLabel('Clearance reason').fill(reason);
  await form.getByRole('button', { name: releaseButton }).click();
}

async function stock(lotId: string, batchId: string, batchNumber: string) {
  return withJourneyDb(
    async (db) =>
      (
        await db.query(
          `SELECT COALESCE(SUM(b."onHandUnits") FILTER (WHERE b."inventoryLotId"=$2 AND b.disposition='AVAILABLE'), 0)::int AS available,
            COALESCE(SUM(b."onHandUnits") FILTER (WHERE b."inventoryLotId"=$2 AND b.disposition='QUARANTINE'), 0)::int AS quarantined,
            COALESCE(SUM(b."onHandUnits") FILTER (WHERE b."branchId"=$4 AND b.disposition='AVAILABLE'), 0)::int AS "otherBranch"
       FROM pharmacy_stock_balances b
       JOIN pharmacy_inventory_lots l ON (l."organizationId", l.id)=(b."organizationId", b."inventoryLotId")
       JOIN pharmacy_manufacturing_batches m ON (m."organizationId", m.id)=(l."organizationId", l."manufacturingBatchId")
      WHERE b."organizationId"=$1 AND ((b."inventoryLotId"=$2 AND m.id=$3 AND m."batchNumber"=$5 AND b."stockLocationId"=$6)
         OR (b."branchId"=$4 AND m."medicineId"=(SELECT "medicineId" FROM pharmacy_manufacturing_batches WHERE id=$3)))`,
          [organizationId, lotId, batchId, PHARMACY_E2E.branchId, batchNumber, shelf.id]
        )
      ).rows[0]
  );
}

async function money() {
  return withJourneyDb(
    async (db) =>
      (
        await db.query(
          `SELECT (SELECT COUNT(*)::int FROM pharmacy_sales WHERE "organizationId"=$1 AND "branchId"=$2 AND status='COMPLETED') AS "completedSales",
            (SELECT COUNT(*)::int FROM pharmacy_tenders WHERE "organizationId"=$1 AND "branchId"=$2) AS tenders,
            (SELECT COALESCE(SUM("amountMinor"), 0)::int FROM pharmacy_tenders WHERE "organizationId"=$1 AND "branchId"=$2) AS "tenderMinor",
            (SELECT COUNT(*)::int FROM pharmacy_drawer_movements m
               JOIN pharmacy_drawer_sessions s ON (s."organizationId", s.id)=(m."organizationId", m."drawerSessionId")
               WHERE s."organizationId"=$1 AND s."branchId"=$2) AS "drawerMovements",
            (SELECT COALESCE(SUM(m."amountMinor"), 0)::int FROM pharmacy_drawer_movements m
               JOIN pharmacy_drawer_sessions s ON (s."organizationId", s.id)=(m."organizationId", m."drawerSessionId")
               WHERE s."organizationId"=$1 AND s."branchId"=$2) AS "drawerMinor"`,
          [organizationId, branch.id]
        )
      ).rows[0]
  );
}

async function holdEntries(lotId: string, reason: string) {
  return withJourneyDb(
    async (db) =>
      (
        await db.query(
          `SELECT h."actorId", h.authority, h.origin, h."quantityUnits", h.reason,
            m.disposition, m."quantityUnits" AS "movementUnits"
       FROM pharmacy_quarantine_hold_entries h
       JOIN pharmacy_stock_movements m ON (m."organizationId", m.id)=(h."organizationId", h."movementId")
      WHERE h."organizationId"=$1 AND h."branchId"=$2 AND h."inventoryLotId"=$3 AND h.reason=$4`,
          [organizationId, branch.id, lotId, reason]
        )
      ).rows
  );
}

async function actionAudit(
  action: 'releaseQuarantinedPart' | 'releaseSafetyQuarantine',
  lotId: string,
  reason: string
) {
  return withJourneyDb(
    async (db) =>
      (
        await db.query(
          `SELECT "actorId", outcome, source, (input->>'units')::int AS units
       FROM audit_logs
      WHERE "organizationId"=$1 AND action=$5
        AND input->>'branchId'=$2 AND input->>'inventoryLotId'=$3 AND input->>'reason'=$4`,
          [organizationId, branch.id, lotId, reason, action]
        )
      ).rows
  );
}
