import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect as playwrightExpect, test, type Page } from '@playwright/test';
import pg from 'pg';

import { chooseSelectField } from '../fixtures/select-field';
import type { JourneyFixture } from './pharmacy-journey-17.fixture';

// Use the standard Playwright Chromium projects with a migrated, disposable
// loopback PostgreSQL database named pharmacy_journey17_e2e. Point the app and
// the runner's DATABASE_URL and PHARMACY_JOURNEY_17_DATABASE_URL at that database
// with the runtime role. Each viewport creates its own synthetic tenant.
const inventory = '/pharmacy/inventory';
const success = 'Inventory action completed.';
const refusal = 'The inventory action could not be completed. Review the fields and try again.';
const reason = 'Second count confirmed three damaged units missing from the shelf.';
const execFileAsync = promisify(execFile);
const expect = playwrightExpect.configure({ timeout: 15_000 });

test.skip(
  !process.env.PHARMACY_JOURNEY_17_DATABASE_URL,
  'Requires the disposable Journey 17 database (PHARMACY_JOURNEY_17_DATABASE_URL).'
);

function card(page: Page, name: string) {
  return page.locator('[data-slot="section-card"]').filter({
    has: page.getByRole('heading', { name, exact: true }),
  });
}

function branchPicker(page: Page) {
  return card(page, 'Working branch').getByRole('combobox');
}

function physicalCount(page: Page) {
  return card(page, 'Physical count');
}

function notice(page: Page, role: 'alert' | 'status', copy: string) {
  return page.getByRole(role).and(page.getByText(copy, { exact: true }));
}

async function openBranch(page: Page, branch: JourneyFixture['main']) {
  await chooseSelectField(branchPicker(page), { label: branch.label });
  await page.getByRole('button', { name: 'Open branch', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('branch') === branch.id);
  await expect(branchPicker(page)).toContainText(branch.label);
}

async function signIn(page: Page, origin: string, email: string, password: string) {
  const login = new URL('/login', origin);
  login.searchParams.set('callbackUrl', inventory);
  await page.goto(login.href);
  await expect(page.locator('form[action="/login/submit"]')).toHaveAttribute(
    'data-hydrated',
    'true'
  );
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(new URL(inventory, origin).href, { timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Inventory', level: 1 })).toBeVisible();
}

async function visibleStock(page: Page, units: number, arrangement: RegExp) {
  const summary = page.getByRole('region', { name: 'Inventory summary' });
  await expect(
    summary
      .locator('[data-slot="stat"]')
      .filter({ hasText: 'Available units' })
      .locator('.stat-figure')
  ).toHaveText(String(units));
  await expect(
    page.getByRole('region', { name: 'Pharmacy inventory batches' }).getByRole('cell', {
      name: arrangement,
    })
  ).toBeVisible();
}

test('Journey 17 | a second stock worker must sign before a variance moves stock or value', async ({
  baseURL,
  browser,
  browserName,
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  test.skip(browserName !== 'chromium', 'Journey 17 runs on Chromium projects only.');
  const viewport =
    testInfo.project.name === 'mobile-chromium'
      ? { width: 375, height: 812 }
      : { width: 1440, height: 900 };
  await page.setViewportSize(viewport);

  const localApp = new URL(baseURL ?? '');
  if (
    localApp.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(localApp.hostname) ||
    !localApp.port ||
    localApp.username ||
    localApp.password
  ) {
    throw new Error('Journey 17 requires an explicit local Playwright app origin and port.');
  }
  const organizationId = `journey-17-${randomBytes(8).toString('hex')}`;
  const origin = `http://${organizationId}.localhost:${localApp.port}`;
  const password = `J17!${randomBytes(16).toString('hex')}`;
  const { stdout } = await execFileAsync(
    'bun',
    [join(__dirname, 'pharmacy-journey-17.fixture.ts'), organizationId],
    { timeout: 45_000, env: { ...process.env, JOURNEY_17_PASSWORD: password } }
  );
  // The catalog helper can print its own progress before the fixture result.
  const { clerk, signer, main, annex, productId } = JSON.parse(
    stdout.trim().split('\n').at(-1)!
  ) as JourneyFixture;
  const db = new pg.Client({ connectionString: process.env.PHARMACY_JOURNEY_17_DATABASE_URL });
  await db.connect();
  try {
    await db.query("SELECT set_config('app.current_organization_id', $1, false)", [organizationId]);
    const counts = () =>
      db
        .query<{ id: string; lineId: string }>(
          `SELECT c.id, l.id AS "lineId", c."branchId", c.status, c."varianceThreshold",
          c."createdById", c."approvedById", c."approvedAt", c."varianceReason",
          l."inventoryLotId", l."stockLocationId", l."expectedUnits", l."expectedSealedPacks",
          l."expectedLooseUnits", l."countedUnits", l."countedSealedPacks", l."countedLooseUnits",
          l."varianceUnits"
        FROM pharmacy_inventory_counts c LEFT JOIN pharmacy_inventory_count_lines l
          ON l."organizationId" = c."organizationId" AND l."countId" = c.id
        WHERE c."organizationId" = $1`,
          [organizationId]
        )
        .then(({ rows }) => rows);
    const balances = () =>
      db
        .query(
          `SELECT "branchId", "inventoryLotId", "stockLocationId", "onHandUnits", "sealedPacks", "looseUnits"
        FROM pharmacy_stock_balances
        WHERE "organizationId" = $1 AND disposition = 'AVAILABLE'
        ORDER BY CASE WHEN "branchId" = $2 THEN 0 ELSE 1 END`,
          [organizationId, main.id]
        )
        .then(({ rows }) => rows);
    const adjustments = () =>
      db
        .query(
          `SELECT "branchId", "inventoryLotId", "stockLocationId", "actorId", "quantityUnits",
          "sealedPackDelta", "looseUnitDelta", disposition, reason
        FROM pharmacy_stock_movements WHERE "organizationId" = $1 AND kind = 'ADJUSTMENT'`,
          [organizationId]
        )
        .then(({ rows }) => rows);
    const journal = () =>
      db
        .query<{ entryId: string }>(
          `SELECT e.id AS "entryId", e."sourceKind", e."sourceId",
          e.currency, e."actorId", e."branchId", e.description,
          l."accountCode", l.side, l."amountMinor", l."sourceLineId",
          l."branchId" AS "lineBranchId", l."productId", l."lotId", l."locationId"
        FROM finance_journal_entries e LEFT JOIN finance_journal_lines l
          ON l."organizationId" = e."organizationId" AND l."entryId" = e.id
        WHERE e."organizationId" = $1
        ORDER BY l.side::text DESC`,
          [organizationId]
        )
        .then(({ rows }) => rows);
    const approvalAudit = (countId: string) =>
      db
        .query(
          `SELECT "actorId", "actorName", "actorType", source, outcome, "errorCode", "errorMessage",
          metadata->>'branchId' AS "branchId", input->>'countId' AS "countId"
        FROM audit_logs
        WHERE "organizationId" = $1 AND action = 'approveCount' AND input->>'countId' = $2
        ORDER BY outcome::text, "errorCode"`,
          [organizationId, countId]
        )
        .then(({ rows }) => rows);

    const startingStock = [
      {
        branchId: main.id,
        inventoryLotId: main.lotId,
        stockLocationId: main.locationId,
        onHandUnits: 50,
        sealedPacks: 5,
        looseUnits: 0,
      },
      {
        branchId: annex.id,
        inventoryLotId: annex.lotId,
        stockLocationId: annex.locationId,
        onHandUnits: 70,
        sealedPacks: 7,
        looseUnits: 0,
      },
    ];
    const frozenLine = {
      branchId: main.id,
      inventoryLotId: main.lotId,
      stockLocationId: main.locationId,
      createdById: clerk.id,
      varianceThreshold: 2,
      expectedUnits: 50,
      expectedSealedPacks: 5,
      expectedLooseUnits: 0,
      countedUnits: 47,
      countedSealedPacks: 4,
      countedLooseUnits: 7,
      varianceUnits: -3,
    };

    const count =
      await test.step('Clerk freezes a three-unit shortfall at their own branch', async () => {
        await signIn(page, origin, clerk.email, password);
        await expect(branchPicker(page)).toContainText(main.label);
        await branchPicker(page).click();
        await expect(page.getByRole('listbox').getByRole('option')).toHaveText([main.label]);
        await page.keyboard.press('Escape');
        await visibleStock(page, 50, /5 sealed \+ 0 loose/);
        expect(await balances()).toEqual(startingStock);
        expect(await counts()).toEqual([]);

        const form = physicalCount(page);
        await chooseSelectField(form.getByRole('combobox'), { label: main.positionLabel });
        await form.getByLabel('Variance threshold').fill('2');
        await form.getByLabel('Counted sealed packs').fill('4');
        await form.getByLabel('Counted loose units').fill('7');
        await form.getByRole('button', { name: 'Freeze count scope' }).click();
        await expect(notice(page, 'status', success)).toBeVisible();
        await expect(form.getByText('Awaiting coauth', { exact: true })).toBeVisible();
        await expect(form.getByText(/variance 3 units/)).toBeVisible();
        const rows = await counts();
        expect(rows).toEqual([expect.objectContaining(frozenLine)]);
        return rows[0]!;
      });

    async function expectPending(actorPage: Page) {
      await expect(
        physicalCount(actorPage).getByText('Awaiting coauth', { exact: true })
      ).toBeVisible();
      await visibleStock(actorPage, 50, /5 sealed \+ 0 loose/);
      expect(await counts()).toEqual([
        expect.objectContaining({
          ...frozenLine,
          id: count.id,
          lineId: count.lineId,
          status: 'AWAITING_COAUTH',
          approvedById: null,
          approvedAt: null,
          varianceReason: null,
        }),
      ]);
      expect(await balances()).toEqual(startingStock);
      expect(await adjustments()).toEqual([]);
      expect(await journal()).toEqual([]);
    }

    await expectPending(page);
    for (const soloPin of [undefined, '2468']) {
      await test.step(
        soloPin ? 'Clerk is refused the solo-owner PIN path' : 'Clerk is refused self-approval',
        async () => {
          // Reopen without the prior notice so only this submission can produce the alert.
          await page.goto(new URL(`${inventory}?branch=${main.id}`, origin).href);
          const form = physicalCount(page);
          await form.getByLabel('Variance reason').fill(reason);
          if (soloPin) await form.getByLabel('Your PIN, if you work alone').fill(soloPin);
          await form.getByRole('button', { name: 'Co-authorize variance' }).click();
          await expect(notice(page, 'alert', refusal)).toBeVisible();
          await expectPending(page);
        }
      );
    }

    const secondActor = await browser.newContext({
      viewport,
      isMobile: testInfo.project.use.isMobile,
      hasTouch: testInfo.project.use.hasTouch,
    });
    try {
      const supervisor = await secondActor.newPage();
      await test.step('Second stock worker signs at the counted branch', async () => {
        await signIn(supervisor, origin, signer.email, password);
        await openBranch(supervisor, main);
        await expectPending(supervisor);
        const form = physicalCount(supervisor);
        await expect(form.getByLabel('Your PIN, if you work alone')).toHaveCount(0);
        await form.getByLabel('Variance reason').fill(reason);
        await form.getByRole('button', { name: 'Co-authorize variance' }).click();
        await expect(notice(supervisor, 'status', success)).toBeVisible();
        await expect(form.getByText('Approved', { exact: true })).toBeVisible();
        await expect(form.getByText(`Reason: ${reason}`, { exact: true })).toBeVisible();
        await expect(form.getByRole('button', { name: 'Co-authorize variance' })).toHaveCount(0);
        await visibleStock(supervisor, 47, /4 sealed \+ 7 loose/);
      });

      await test.step('The other branch is unchanged and has no count to approve', async () => {
        await openBranch(supervisor, annex);
        await visibleStock(supervisor, 70, /7 sealed \+ 0 loose/);
        await expect(physicalCount(supervisor).getByText(/variance 3 units/)).toHaveCount(0);
        await expect(
          physicalCount(supervisor).getByRole('button', { name: 'Co-authorize variance' })
        ).toHaveCount(0);
      });
    } finally {
      await secondActor.close();
    }

    await test.step('Database records one adjustment, a balanced journal and attributed audit', async () => {
      expect(await counts()).toEqual([
        expect.objectContaining({
          ...frozenLine,
          id: count.id,
          lineId: count.lineId,
          status: 'APPROVED',
          approvedById: signer.id,
          approvedAt: expect.any(Date),
          varianceReason: reason,
        }),
      ]);
      expect(await balances()).toEqual([
        { ...startingStock[0], onHandUnits: 47, sealedPacks: 4, looseUnits: 7 },
        startingStock[1],
      ]);
      expect(await adjustments()).toEqual([
        {
          branchId: main.id,
          inventoryLotId: main.lotId,
          stockLocationId: main.locationId,
          actorId: signer.id,
          quantityUnits: -3,
          sealedPackDelta: -1,
          looseUnitDelta: 7,
          disposition: 'AVAILABLE',
          reason: `Inventory count ${count.id}`,
        },
      ]);
      const legs = await journal();
      const entryId = legs[0]?.entryId;
      expect(entryId).toEqual(expect.any(String));
      const posting = {
        entryId,
        sourceKind: 'PHARMACY_INVENTORY_COUNT_LINE',
        sourceId: count.lineId,
        currency: 'PKR',
        actorId: signer.id,
        branchId: main.id,
        lineBranchId: main.id,
        description: `Inventory count ${count.id}`,
        amountMinor: 375,
        sourceLineId: count.lineId,
        productId,
        lotId: main.lotId,
        locationId: main.locationId,
      };
      expect(legs).toEqual([
        { ...posting, accountCode: 'INVENTORY_SHRINKAGE', side: 'DEBIT' },
        { ...posting, accountCode: 'INVENTORY', side: 'CREDIT' },
      ]);
      const audit = { actorType: 'USER', source: 'TRPC', branchId: main.id, countId: count.id };
      // The existing audit writer commits asynchronously after a server action.
      await expect
        .poll(() => approvalAudit(count.id))
        .toEqual([
          {
            ...audit,
            actorId: clerk.id,
            actorName: clerk.name,
            outcome: 'FAILURE',
            errorCode: 'BAD_REQUEST',
            errorMessage: 'COAUTH_REQUIRED',
          },
          {
            ...audit,
            actorId: clerk.id,
            actorName: clerk.name,
            outcome: 'FAILURE',
            errorCode: 'FORBIDDEN',
            errorMessage:
              'Only the pharmacy owner who works alone can approve their own count, with their current PIN.',
          },
          {
            ...audit,
            actorId: signer.id,
            actorName: signer.name,
            outcome: 'SUCCESS',
            errorCode: null,
            errorMessage: null,
          },
        ]);
    });
  } finally {
    await db.end();
  }
});
