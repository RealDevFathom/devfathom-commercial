import { expect as playwrightExpect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

import { chooseSelectField } from '../fixtures/select-field';
import { PHARMACY_E2E } from '../pharmacy-counter-fixture';
import {
  invitedMember,
  ledgerSnapshot,
  secondBranch,
  prepareTwoBranchPharmacy,
  withJourneyDb,
} from './pharmacy-journey-21.fixture';

const expect = playwrightExpect.configure({ timeout: 30_000 });

const { organizationId, adminId, branchId, branchName, branchCode, cashierRoleId, medicines } =
  PHARMACY_E2E;

async function signInOwner(page: Page) {
  await page.goto('/login');
  // The login form can submit natively before hydration. The password toggle
  // proves its client handlers are now attached.
  const password = page.locator('input[name="password"]');
  await expect(async () => {
    if ((await password.getAttribute('type')) === 'password') {
      await page.getByRole('button', { name: 'Show password' }).click();
    }
    await expect(password).toHaveAttribute('type', 'text');
  }).toPass();
  await page.getByLabel('Email').fill(process.env.PHARMACY_E2E_ADMIN_EMAIL!);
  await password.fill(process.env.PHARMACY_E2E_ADMIN_PASSWORD!);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/, { timeout: 90_000 });
}

// Run with the root Playwright config against the seeded pharmacy-counter-e2e
// tenant host, a disposable runtime database and EMAIL_DELIVERY_MODE=capture.
// Sync the platform catalog, then run scripts/seed-pharmacy-e2e.ts on that database.
// PHARMACY_JOURNEY_21=1 bunx playwright test tests/e2e/journeys/pharmacy-journey-21.spec.ts --workers=1
// Start with a fresh seed so each viewport has a seat available to invite.
test('journey 21 — owner invites a cashier and grants only one branch', async ({
  page: owner,
  browser,
  browserName,
  baseURL,
}, testInfo) => {
  test.skip(process.env.PHARMACY_JOURNEY_21 !== '1', 'Requires the disposable Journey 21 lane.');
  testInfo.setTimeout(240_000);
  expect(browserName).toBe('chromium');
  expect(process.env.EMAIL_DELIVERY_MODE).toBe('capture');
  expect(baseURL).toBeDefined();
  const tenant = new URL(baseURL!);
  expect(tenant.hostname).toBe('pharmacy-counter-e2e.localhost');
  expect(tenant.protocol).toBe('http:');

  const mobile = testInfo.project.use.isMobile === true;
  const viewport = mobile ? { width: 375, height: 812 } : { width: 1440, height: 900 };
  await owner.setViewportSize(viewport);
  expect(owner.viewportSize()).toEqual(viewport);
  await prepareTwoBranchPharmacy();

  const before = await ledgerSnapshot();
  expect(before.map((branch) => branch.branchId)).toEqual([secondBranch.id, branchId]);
  for (const [id, units] of [
    [branchId, medicines.otc.onHandUnits],
    [secondBranch.id, secondBranch.onHandUnits],
  ] as const) {
    const branchStock = before.find((branch) => branch.branchId === id)?.stock;
    expect(branchStock).toContainEqual(
      expect.objectContaining({
        disposition: 'AVAILABLE',
        manufacturingBatchId: medicines.otc.batchId,
        onHandUnits: units,
      })
    );
  }

  const suffix = randomUUID().slice(0, 8);
  const name = `Synthetic Cashier ${suffix}`;
  const email = `journey-21-${suffix}@pharmacy-counter-e2e.devfathom.invalid`;
  const assignmentsPath = '/pharmacy/settings/branches';
  const assignedBranchId = secondBranch.id;

  const invitation = await test.step('the owner sends a Cashier invitation', async () => {
    await signInOwner(owner);
    await owner.goto('/team');
    await expect(owner.getByRole('heading', { name: 'Team', exact: true })).toBeVisible();
    const addMember = owner.getByRole('button', { name: 'Add Member', exact: true });
    await expect(addMember).toBeVisible();
    await addMember.click();
    await expect(owner.getByRole('heading', { name: 'Add Team Member' })).toBeVisible();
    await owner.getByPlaceholder('Ali Raza', { exact: true }).fill(name);
    await owner.getByPlaceholder('ali@pharmacy.pk', { exact: true }).fill(email);
    await owner.getByPlaceholder('Pharmacist', { exact: true }).fill('Cashier');
    await chooseSelectField(owner.getByRole('combobox', { name: 'Department', exact: true }), {
      label: 'Leadership',
    });
    await chooseSelectField(owner.getByRole('combobox', { name: 'Role', exact: true }), {
      label: 'Cashier',
    });
    await owner.getByRole('button', { name: 'Send Invite', exact: true }).click();
    await expect(
      owner.getByRole('status').filter({ hasText: `Invitation sent to ${email}` })
    ).toBeVisible();

    const shareLink = owner.getByText(/^http:\/\/[^\s]+\/invite\/[^\s]+$/);
    await expect(shareLink).toBeVisible();
    const link = new URL(await shareLink.innerText());
    expect(link.origin).toBe(tenant.origin);
    await owner.getByRole('button', { name: 'Done', exact: true }).click();

    const pending = await invitedMember(email);
    expect(pending).toEqual([
      {
        id: expect.any(String),
        status: 'INVITED',
        role: 'EMPLOYEE',
        organizationRoleId: cashierRoleId,
        acceptedAt: null,
        invitedById: adminId,
      },
    ]);
    return { link: link.href, memberId: pending[0]!.id };
  });

  const memberContext = await browser.newContext({
    baseURL,
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    userAgent: testInfo.project.use.userAgent,
    deviceScaleFactor: testInfo.project.use.deviceScaleFactor,
  });
  try {
    const member = await memberContext.newPage();
    await test.step('the member accepts, but the counter refuses an unassigned member', async () => {
      await member.goto(invitation.link);
      await expect(member.getByRole('heading', { name: 'Welcome, Synthetic' })).toBeVisible();
      await expect(member.getByText(email, { exact: true })).toBeVisible();
      const password = 'Journey21CashierSynthetic2026!';
      await member.getByLabel('New Password').fill(password);
      await member.getByLabel('Confirm Password').fill(password);
      await member.getByLabel('Phone').fill('+12025550121');
      await member.getByRole('button', { name: 'Create account', exact: true }).click();
      await expect(member).toHaveURL(/\/dashboard(?:\?|$)/);

      await member.goto('/pharmacy/counter');
      await expect(
        member
          .getByRole('alert')
          .getByText('You are not assigned to an active branch, so this counter cannot sell.', {
            exact: true,
          })
      ).toBeVisible();
      await expect(member.getByRole('combobox', { name: 'Branch', exact: true })).toHaveCount(0);
      await expect(member.getByLabel('Opening cash', { exact: true })).toHaveCount(0);
    });

    await test.step('the owner picks exactly one of the two active branches', async () => {
      await owner.goto(assignmentsPath);
      await expect(owner.getByRole('heading', { name: 'Who works at which branch' })).toBeVisible();

      const branch = owner
        .getByRole('combobox', { name: 'Branch', exact: true })
        .and(owner.locator('[data-select-field-trigger]'));
      await branch.click();
      await expect(owner.getByRole('listbox').getByRole('option')).toHaveText([
        `${branchName} (${branchCode})`,
        `${secondBranch.name} (${secondBranch.code})`,
      ]);
      await owner
        .getByRole('option', { name: `${secondBranch.name} (${secondBranch.code})`, exact: true })
        .click();
      await chooseSelectField(owner.getByRole('combobox', { name: 'Member', exact: true }), {
        label: `${name} — Cashier`,
      });
      await owner.getByRole('button', { name: 'Assign', exact: true }).click();
      await expect(owner.getByText('Assignment saved.', { exact: true })).toBeVisible();
      await expect(
        owner.getByText(`${name} at ${secondBranch.name}`, { exact: true })
      ).toBeVisible();
      await expect(owner.getByText(`${name} at ${branchName}`, { exact: true })).toHaveCount(0);
    });

    await test.step('the cashier sees only their branch and the other counter refuses them', async () => {
      await member.reload();
      const branch = member.getByRole('combobox', { name: 'Branch', exact: true });
      await expect(branch).toBeVisible();
      await expect(branch.locator('option')).toHaveText([secondBranch.name]);
      await expect(branch).toHaveValue(assignedBranchId);
      const openingCash = member.getByLabel('Opening cash', { exact: true });
      await expect(openingCash).toBeEnabled();
      await expect(openingCash).toHaveValue('');
      await expect(
        member.getByText(/Ask a manager or owner to declare any opening float/)
      ).toBeVisible();

      // A normal branch-specific page URL must not reveal the unassigned counter.
      await member.goto(`/pharmacy/counter?branchId=${branchId}`);
      await expect(member.getByRole('heading', { name: 'Counter unavailable' })).toBeVisible();
      await expect(
        member
          .getByRole('alert')
          .filter({ hasText: 'This branch could not be verified for your account.' })
      ).toBeVisible();
      await expect(branch).toHaveCount(0);
      await expect(member.getByLabel('Opening cash', { exact: true })).toHaveCount(0);
      await expect(member.getByText(branchName, { exact: true })).toHaveCount(0);
    });
  } finally {
    await memberContext.close();
  }

  await test.step('the database retains one assignment, its owner audit row and the unchanged ledgers', async () => {
    const { memberId } = invitation;
    expect(await invitedMember(email)).toEqual([
      {
        id: memberId,
        status: 'ACTIVE',
        role: 'EMPLOYEE',
        organizationRoleId: cashierRoleId,
        acceptedAt: expect.any(Date),
        invitedById: adminId,
      },
    ]);
    const assignments = await withJourneyDb(async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `SELECT id, "branchId", active FROM pharmacy_branch_assignments
         WHERE "organizationId" = $1 AND "userId" = $2`,
        [organizationId, memberId]
      );
      return rows;
    });
    expect(assignments).toEqual([
      { id: expect.any(String), branchId: assignedBranchId, active: true },
    ]);
    const assignmentId = assignments[0]!.id;

    await expect
      .poll(() =>
        withJourneyDb(async (db) => {
          const { rows } = await db.query(
            `SELECT "actorId", source, outcome, "targetType", metadata FROM audit_logs
           WHERE "organizationId" = $1 AND action = 'pharmacyBranchAssignments.assign' AND "targetId" = $2`,
            [organizationId, assignmentId]
          );
          return rows;
        })
      )
      .toEqual([
        {
          actorId: adminId,
          source: 'TRPC',
          outcome: 'SUCCESS',
          targetType: 'PharmacyBranchAssignment',
          metadata: expect.objectContaining({
            action: 'assign',
            branchId: assignedBranchId,
            userId: memberId,
          }),
        },
      ]);
    expect(await ledgerSnapshot()).toEqual(before);
  });
});
