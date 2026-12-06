import { expect, type Locator, type Page } from '@playwright/test';
import type { Client } from 'pg';

import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  clerk,
  colleague,
  destination,
  organization,
  source,
  test,
} from './pharmacy-journey-18.fixture';

const transfers = '/pharmacy/inventory/transfers';
const otc = PHARMACY_E2E.medicines.otc;
const controlled = PHARMACY_E2E.medicines.controlled;
const units = 7;
const costMinor = 125; // Synthetic Fathomol costs PKR 1.25 per loose unit.

async function signIn(
  page: Page,
  origin: string,
  actor: typeof clerk | typeof colleague,
  password: string
) {
  await page.goto(new URL('/login', origin).href);
  const input = page.locator('input[name="password"]');
  // A password toggle that responds proves the client owns the login form.
  await expect(async () => {
    if ((await input.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password', exact: true }).click();
    }
    await expect(input).toHaveAttribute('type', 'text', { timeout: 500 });
  }).toPass({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Hide password', exact: true }).click();
  await page.getByLabel('Email').fill(actor.email);
  await input.fill(password);
  const chooser = page.getByText('Choose a workspace', { exact: true });
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await Promise.race([
    page.waitForURL((url) => url.origin === origin && url.pathname !== '/login'),
    chooser.waitFor({ state: 'visible' }),
  ]);
  if (await chooser.isVisible()) {
    await page.getByRole('button', { name: /Fathom Pharmacy E2E/ }).click();
  }
  await page.waitForURL((url) => url.origin === origin && url.pathname !== '/login');
}

async function switchBranch(page: Page, branch: typeof source | typeof destination) {
  await chooseSelectField(page.getByRole('combobox', { name: 'Branch', exact: true }), {
    label: `${branch.name} · Lahore`,
  });
  await page.getByRole('button', { name: 'Open branch', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('branch') === branch.id);
  await expect(page.getByRole('combobox', { name: 'Branch', exact: true })).toContainText(
    branch.name
  );
}

async function visibleStock(
  page: Page,
  origin: string,
  branch: typeof source | typeof destination,
  expected: { available: number; held: number }
) {
  await page.goto(new URL(`/pharmacy/inventory?branch=${branch.id}`, origin).href);
  await expect(page.getByRole('heading', { name: 'Inventory', exact: true })).toBeVisible();
  const summary = page.getByRole('region', { name: 'Inventory summary' });
  for (const [label, value] of [
    ['Available units', expected.available],
    ['Held units', expected.held],
  ] as const) {
    const stat = summary.locator('[data-slot="stat"]').filter({
      has: page.getByText(label, { exact: true }),
    });
    await expect(stat.getByText(value.toLocaleString('en-US'), { exact: true })).toBeVisible();
  }
}

async function allocate(page: Page, lotId: string) {
  const form = page.getByRole('form', { name: 'Allocate a transfer' });
  const submit = form.getByRole('button', { name: 'Allocate transfer', exact: true });
  await expect(submit).toBeEnabled();
  await chooseSelectField(
    form.getByRole('combobox', { name: 'Destination branch and receiving location' }),
    { label: `${destination.name} · ${destination.location}` }
  );
  await chooseSelectField(
    form.getByRole('combobox', { name: 'Stock line 1', exact: true }),
    `${lotId}:${PHARMACY_E2E.stockLocationId}`
  );
  await form.locator('input[name="units:0"]').fill(String(units));
  await submit.click();
}

async function transferRow(card: Locator, received: number) {
  const row = card.getByRole('row').filter({ hasText: otc.batchNumber });
  await expect(row.getByRole('cell').nth(0)).toContainText(otc.brandName);
  await expect(row.getByRole('cell').nth(2)).toHaveText(
    `${source.location} → ${destination.location}`
  );
  await expect(row.getByRole('cell').nth(3)).toHaveText(/^\s*7\s*0 sealed \+ 7 loose\s*$/);
  await expect(row.getByRole('cell').nth(4)).toHaveText(String(received));
  await expect(row.getByRole('cell').nth(5)).toHaveText('—');
}

async function branchStock(db: Client, branchId: string) {
  const result = await db.query<{
    available: number;
    held: number;
    batchAvailable: number;
    batchTransit: number;
  }>(
    `SELECT
      COALESCE(sum(b."onHandUnits") FILTER (WHERE b.disposition = 'AVAILABLE'), 0)::int AS available,
      COALESCE(sum(b."onHandUnits") FILTER (WHERE b.disposition <> 'AVAILABLE'), 0)::int AS held,
      COALESCE(sum(b."onHandUnits") FILTER (WHERE b.disposition = 'AVAILABLE'
        AND l."manufacturingBatchId" = $3), 0)::int AS "batchAvailable",
      COALESCE(sum(b."onHandUnits") FILTER (WHERE b.disposition = 'IN_TRANSIT'
        AND l."manufacturingBatchId" = $3), 0)::int AS "batchTransit"
      FROM pharmacy_stock_balances b
      JOIN pharmacy_inventory_lots l ON l."organizationId" = b."organizationId" AND l.id = b."inventoryLotId"
      WHERE b."organizationId" = $1 AND b."branchId" = $2`,
    [organization, branchId, otc.batchId]
  );
  return result.rows[0]!;
}

async function transferRecords(db: Client) {
  return (
    await db.query<{ id: string }>(
      `SELECT id FROM pharmacy_interbranch_transfers
      WHERE "organizationId" = $1 AND "fromBranchId" = $2 AND "toBranchId" = $3`,
      [organization, source.id, destination.id]
    )
  ).rows;
}

async function transferLine(db: Client, transferId: string) {
  const { rows } = await db.query<{ id: string; receivedUnits: number; quantityUnits: number }>(
    `SELECT id, "receivedUnits", "quantityUnits", "sourceStockLocationId", "destinationStockLocationId"
      FROM pharmacy_interbranch_transfer_lines
      WHERE "organizationId" = $1 AND "transferId" = $2`,
    [organization, transferId]
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    quantityUnits: units,
    sourceStockLocationId: PHARMACY_E2E.stockLocationId,
    destinationStockLocationId: destination.locationId,
  });
  return rows[0]!;
}

async function journal(db: Client, lineId: string) {
  return (
    await db.query(
      `SELECT e."branchId" AS "postingBranch", e."actorId", e.currency,
            l."branchId", l."accountCode", l.side, l."amountMinor"
      FROM finance_journal_entries e
      JOIN finance_journal_lines l ON l."organizationId" = e."organizationId" AND l."entryId" = e.id
      WHERE e."organizationId" = $1 AND e."sourceKind" = 'PHARMACY_INTERBRANCH_TRANSFER_LINE'
        AND e."sourceId" = $2`,
      [organization, lineId]
    )
  ).rows;
}

function leg(postingBranch: string, branchId: string, accountCode: string, side: string) {
  return {
    postingBranch,
    branchId,
    accountCode,
    side,
    amountMinor: units * costMinor,
    actorId: clerk.id,
    currency: 'PKR',
  };
}

test.skip(process.env.PHARMACY_E2E !== '1', 'Requires the disposable pharmacy E2E seed.');

test.describe('Pharmacy journey 18', () => {
  test.describe.configure({ timeout: 120_000 });

  test('the stock clerk sends and receives once, without counting stock in transit as available', async ({
    page,
    browser,
    browserName,
    journey: { db, password, origin },
  }, testInfo) => {
    expect(browserName).toBe('chromium');
    const viewport =
      testInfo.project.name === 'mobile-chromium'
        ? { width: 375, height: 812 }
        : { width: 1440, height: 900 };
    await page.setViewportSize(viewport);
    // Check the persisted rights before exercising the transfer workflow.
    const { rows: stockClerkRights } = await db.query(
      `SELECT u.id, u.department, u.role, p.capability, p.effect,
              EXISTS (SELECT 1 FROM user_permission_overrides o
                WHERE o."organizationId" = u."organizationId" AND o."userId" = u.id
                  AND (o."expiresAt" IS NULL OR o."expiresAt" > now())) AS "hasOverrides"
       FROM users u
       JOIN organization_role_permissions p ON p."organizationId" = u."organizationId"
         AND p."organizationRoleId" = u."organizationRoleId"
       WHERE u."organizationId" = $1 AND u.id IN ($2, $3)
       ORDER BY u.id`,
      [organization, clerk.id, colleague.id]
    );
    expect(stockClerkRights, 'Store clerks have inventory rights only').toEqual(
      [clerk, colleague].map(({ id }) => ({
        id,
        department: 'STORE',
        role: 'EMPLOYEE',
        capability: 'pharmacy:inventory',
        effect: 'ALLOW',
        hasOverrides: false,
      }))
    );

    const sourceBefore = await branchStock(db, source.id);
    const destinationBefore = await branchStock(db, destination.id);
    expect(sourceBefore.batchAvailable).toBeGreaterThan(units);
    expect(sourceBefore.batchTransit).toBe(0);
    expect(destinationBefore.batchTransit).toBe(0);

    const { rows: lots } = await db.query<{ id: string; batchId: string; unitCostMinor: number }>(
      `SELECT id, "manufacturingBatchId" AS "batchId", "unitCostMinor" FROM pharmacy_inventory_lots
        WHERE "organizationId" = $1 AND "branchId" = $2 AND "manufacturingBatchId" IN ($3, $4)`,
      [organization, source.id, otc.batchId, controlled.batchId]
    );
    expect(lots).toHaveLength(2);
    const normalLot = lots.find((lot) => lot.batchId === otc.batchId)!;
    const controlledLot = lots.find((lot) => lot.batchId === controlled.batchId)!;
    expect(normalLot.unitCostMinor).toBe(costMinor);

    const openBoard = (page: Page, id: string) =>
      page.goto(new URL(`${transfers}?branch=${id}`, origin).href);
    const priorIds = new Set((await transferRecords(db)).map(({ id }) => id));
    await signIn(page, origin, clerk, password);
    await openBoard(page, source.id);
    await expect(page.getByRole('heading', { name: 'Stock transfers', exact: true })).toBeVisible();
    await expect(page.getByText('Only the owner can change this setting.')).toBeVisible();

    await test.step('refuse controlled stock, then allocate the ordinary lot', async () => {
      await allocate(page, controlledLot.id);
      await expect(
        page
          .getByRole('alert')
          .filter({ hasText: 'Controlled drugs cannot be transferred between branches.' })
      ).toBeVisible();
      expect(new Set((await transferRecords(db)).map(({ id }) => id))).toEqual(priorIds);
      expect(await branchStock(db, source.id)).toEqual(sourceBefore);
      expect(await branchStock(db, destination.id)).toEqual(destinationBefore);
      await allocate(page, normalLot.id);
      await expect(
        page
          .getByRole('status')
          .filter({ hasText: 'Transfer allocated. A colleague must approve it before dispatch.' })
      ).toBeVisible();
    });

    const created = (await transferRecords(db)).filter(({ id }) => !priorIds.has(id));
    expect(created).toHaveLength(1);
    const transferId = created[0]!.id;
    const reference = `TR-${transferId.slice(-8).toUpperCase()}`;
    const cardOn = (screen: Page) =>
      screen.getByTestId('transfer-card').filter({
        has: screen.getByText(new RegExp(`^${reference} · (Outbound|Inbound) · ${units} units$`)),
      });
    const card = cardOn(page);
    const line = await transferLine(db, transferId);
    expect(line.receivedUnits).toBe(0);

    await test.step('the allocator cannot self-approve or dispatch early', async () => {
      await expect(card.getByText('Awaiting approval', { exact: true })).toBeVisible();
      await expect(
        card.getByText('Waiting for a colleague to approve — you allocated this transfer.')
      ).toBeVisible();
      await expect(card.getByRole('button', { name: /^(Approve|Dispatch) / })).toHaveCount(0);
      expect(await branchStock(db, source.id)).toEqual(sourceBefore);
      expect(await branchStock(db, destination.id)).toEqual(destinationBefore);
      expect(await journal(db, line.id)).toEqual([]);
    });

    await test.step('a second stock colleague approves and the clerk dispatches', async () => {
      const otherContext = await browser.newContext({ viewport });
      try {
        const otherPage = await otherContext.newPage();
        await signIn(otherPage, origin, colleague, password);
        await openBoard(otherPage, source.id);
        await cardOn(otherPage)
          .getByRole('button', { name: `Approve ${reference}`, exact: true })
          .click();
        await expect(
          cardOn(otherPage).getByText('Ready to dispatch', { exact: true })
        ).toBeVisible();
      } finally {
        await otherContext.close();
      }
      await openBoard(page, source.id);
      await expect(card.getByText(`approved by ${colleague.name}`, { exact: false })).toBeVisible();
      await card.getByRole('button', { name: `Dispatch ${reference}`, exact: true }).click();
      await expect(
        page
          .getByRole('status')
          .filter({ hasText: 'Transfer dispatched. The stock is now in transit.' })
      ).toBeVisible();
      await expect(card.getByText('In transit', { exact: true })).toBeVisible();
      await expect(
        card.getByText(`Licence ${source.licence} → ${destination.licence}`)
      ).toBeVisible();
      await expect(card.getByRole('button', { name: /^(Dispatch|Receive) / })).toHaveCount(0);
      await transferRow(card, 0);
    });

    const sent = {
      available: sourceBefore.available - units,
      held: sourceBefore.held + units,
      batchAvailable: sourceBefore.batchAvailable - units,
      batchTransit: units,
    };
    const dispatchLegs = [
      leg(source.id, source.id, 'INVENTORY', 'CREDIT'),
      leg(source.id, destination.id, 'INVENTORY_IN_TRANSIT', 'DEBIT'),
    ];

    await test.step('in transit is held at the source and unavailable at either branch', async () => {
      expect(await branchStock(db, source.id)).toEqual(sent);
      expect(await branchStock(db, destination.id)).toEqual(destinationBefore);
      expect(await journal(db, line.id)).toEqual(expect.arrayContaining(dispatchLegs));
      expect(await journal(db, line.id)).toHaveLength(2);
      await visibleStock(page, origin, source, sent);
      await visibleStock(page, origin, destination, destinationBefore);
      await openBoard(page, source.id);
      await switchBranch(page, destination);
      await expect(
        card.getByText(`${source.name} → ${destination.name}`, { exact: true })
      ).toBeVisible();
      await expect(card.getByText('In transit', { exact: true })).toBeVisible();
      await transferRow(card, 0);
    });

    await test.step('refuse an unwitnessed shortfall, then receive the complete shipment', async () => {
      const received = card.getByRole('spinbutton', { name: /^Received units/ });
      const receive = card.getByRole('button', { name: `Receive ${reference}`, exact: true });
      await expect(received).toHaveValue(String(units));
      await received.fill(String(units - 1));
      await receive.click();
      await expect(
        page.getByRole('alert').filter({
          hasText:
            'A short receipt needs a reason, an evidence reference and a witness assigned to this branch who confirms with their own PIN.',
        })
      ).toBeVisible();
      await expect(card.getByText('In transit', { exact: true })).toBeVisible();
      expect((await transferLine(db, transferId)).receivedUnits).toBe(0);
      expect(await branchStock(db, source.id)).toEqual(sent);
      expect(await branchStock(db, destination.id)).toEqual(destinationBefore);
      expect(await journal(db, line.id)).toEqual(expect.arrayContaining(dispatchLegs));
      expect(await journal(db, line.id)).toHaveLength(2);

      await received.fill(String(units));
      await receive.click();
      await expect(
        page.getByRole('status').filter({ hasText: 'Transfer received and closed.' })
      ).toBeVisible();
      await expect(
        card.locator('[data-slot="status-pill"]').filter({ hasText: /^Received$/ })
      ).toBeVisible();
      await transferRow(card, units);
      await expect(receive).toHaveCount(0);
    });

    await test.step('the closed transfer reconciles stock, money, custody and audit at both ends', async () => {
      const { rows } = await db.query(
        `SELECT status, "allocatedById", "approvedById", "dispatchedById", "receivedById",
                "fromLicenceNumber", "toLicenceNumber", "dispatchedAt", "receivedAt"
          FROM pharmacy_interbranch_transfers
          WHERE "organizationId" = $1 AND id = $2`,
        [organization, transferId]
      );
      expect(rows).toEqual([
        {
          status: 'RECEIVED',
          allocatedById: clerk.id,
          approvedById: colleague.id,
          dispatchedById: clerk.id,
          receivedById: clerk.id,
          fromLicenceNumber: source.licence,
          toLicenceNumber: destination.licence,
          dispatchedAt: expect.any(Date),
          receivedAt: expect.any(Date),
        },
      ]);
      expect((await transferLine(db, transferId)).receivedUnits).toBe(units);

      const from = { ...sent, held: sourceBefore.held, batchTransit: 0 };
      const to = {
        ...destinationBefore,
        available: destinationBefore.available + units,
        batchAvailable: destinationBefore.batchAvailable + units,
      };
      expect(await branchStock(db, source.id)).toEqual(from);
      expect(await branchStock(db, destination.id)).toEqual(to);

      const postings = await journal(db, line.id);
      expect(postings).toHaveLength(4);
      expect(postings).toEqual(
        expect.arrayContaining([
          ...dispatchLegs,
          leg(destination.id, destination.id, 'INVENTORY', 'DEBIT'),
          leg(destination.id, destination.id, 'INVENTORY_IN_TRANSIT', 'CREDIT'),
        ])
      );
      await expect
        .poll(
          async () =>
            (
              await db.query(
                `SELECT regexp_replace(action, '^pharmacyInventory[.]', '') AS action, "actorId",
                metadata->>'branchId' AS "branchId", outcome, source
          FROM audit_logs WHERE "organizationId" = $1 AND input->>'transferId' = $2
          ORDER BY action, outcome`,
                [organization, transferId]
              )
            ).rows
        )
        .toEqual([
          {
            action: 'approveTransfer',
            actorId: colleague.id,
            branchId: source.id,
            outcome: 'SUCCESS',
            source: 'TRPC',
          },
          {
            action: 'dispatchTransfer',
            actorId: clerk.id,
            branchId: source.id,
            outcome: 'SUCCESS',
            source: 'TRPC',
          },
          {
            action: 'receiveTransferWithVariance',
            actorId: clerk.id,
            branchId: destination.id,
            outcome: 'SUCCESS',
            source: 'TRPC',
          },
          {
            action: 'receiveTransferWithVariance',
            actorId: clerk.id,
            branchId: destination.id,
            outcome: 'FAILURE',
            source: 'TRPC',
          },
        ]);

      await page.reload();
      await transferRow(card, units);
      await expect(
        card.getByRole('button', { name: `Receive ${reference}`, exact: true })
      ).toHaveCount(0);
      await switchBranch(page, source);
      await expect(
        card.locator('[data-slot="status-pill"]').filter({ hasText: /^Received$/ })
      ).toBeVisible();
      await transferRow(card, units);
      await visibleStock(page, origin, source, from);
      await visibleStock(page, origin, destination, to);
    });
  });
});
