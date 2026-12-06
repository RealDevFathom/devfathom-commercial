import { expect as playwrightExpect, test, type Page } from '@playwright/test';

import {
  customerName,
  deliveredCode,
  journeyDatabase,
  ledgerState,
  logPosition,
  money,
  portalState,
  requestAudit,
  storedPhoto,
  type Journey,
  seedJourney,
} from './pharmacy-journey-24-fixture';

const expect = playwrightExpect.configure({ timeout: 45_000 });
const homePath = '/my-pharmacy';
const note = 'Synthetic journey 24 photo. No patient or medication details.';
const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAFAAAAA8CAIAAAB+RarbAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAqUlEQVRoge3XsQ1EQQhDQfpv9aVf2vSauBXBjkQBYINt5nw9VbPegYHDcFY6NxzRikqzpbNtkoJHklaiZbJ0nod8S9++YbClbkAw65BjuKsQzDrkGA7DWenccEQrKs2WzgM16x0YOAxnpXPDEa2oNFs62yYpeCRpJVomS+d5yLf07RsGW+oGBLMOOYa7CsGsQ47hMJyVzg1HtKLSbOk8ULPegYHDcH+E4Afj1S+cVCIf1QAAAABJRU5ErkJggg==',
  'base64'
);

test.skip(!process.env.PHARMACY_JOURNEY24_OTP_LOG, 'Run via the isolated Journey 24 fixture.');

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--no-proxy-server'],
  },
});

test.describe.configure({ timeout: 120_000 });

test.beforeEach(async ({ page, browserName, isMobile }, testInfo) => {
  test.skip(browserName !== 'chromium', 'Journey 24 exercises desktop and mobile Chromium.');
  expect(testInfo.config.workers, 'The synthetic code sender has one shared log').toBe(1);
  await page.setViewportSize(isMobile ? { width: 375, height: 812 } : { width: 1440, height: 900 });
});

function khataSummary(page: Page) {
  return page.locator('[data-slot="stat"]').filter({ hasText: 'Khata balance' });
}

async function signIn(page: Page, journey: Journey, pool?: ReturnType<typeof journeyDatabase>) {
  const { origin, token } = journey;
  await page.goto(`${origin}${homePath}/join/${token}`);
  await expect(page.getByRole('heading', { name: 'Sign in to your pharmacy' })).toBeVisible();
  const position = await logPosition();
  await page.getByRole('button', { name: 'Send me a code' }).click();
  const codeField = page.getByLabel('Six-digit code');
  await expect(codeField).toBeVisible();
  await expect
    .poll(async () => Boolean(await deliveredCode(position)), {
      message: 'The local mock delivered a code for the visible code form',
    })
    .toBe(true);
  const code = (await deliveredCode(position))!;
  const signInButton = page.getByRole('button', { name: 'Sign in', exact: true });

  if (pool) {
    await codeField.fill(code === '000000' ? '000001' : '000000');
    await signInButton.click();
    await expect(page.getByRole('main').getByRole('alert')).toHaveText(
      'That code is not valid. Request a new code.'
    );
    await expect(codeField).toHaveAttribute('aria-invalid', 'true');
    expect(await portalState(pool, journey)).toEqual({
      sessions: [],
      requests: [],
      link: { otpFailedAttempts: 1, codeConsumed: false },
    });
  }

  await codeField.fill(code);
  await signInButton.click();
  await expect(page).toHaveURL(`${origin}${homePath}`);
  await expect(page.getByRole('heading', { name: `Hello, ${customerName}` })).toBeVisible();
}

test('journey 24: a customer signs in, sees their branch receipts, and sends a prescription photo', async ({
  page,
  baseURL,
}) => {
  const pool = journeyDatabase();
  try {
    const journey = await seedJourney(pool, baseURL!);
    const { main, annex, origin } = journey;
    const before = await ledgerState(pool, journey);
    expect(before).toEqual(
      [main, annex].map((branch) => ({
        branchId: branch.id,
        stock: [
          {
            onHandUnits: branch.stock,
            sealedPacks: branch.stock,
            looseUnits: 0,
            disposition: 'AVAILABLE',
          },
        ],
        movements: 1,
        khata: [{ amountMinor: branch.khata, kind: 'CHARGE' }],
        monetary: { sales: 1, tenders: 0, refunds: 0, vouchers: 0 },
      }))
    );

    await test.step('Open the join link and refuse an incorrect sign-in code', async () => {
      await page.goto(`${origin}${homePath}`);
      await expect(page.getByRole('heading', { name: 'Sign in to your pharmacy' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Your receipts' })).toHaveCount(0);

      await signIn(page, journey, pool);
    });

    await test.step('Find khata and read receipts for the linked branch only', async () => {
      await expect(page.getByText(main.name, { exact: true })).toBeVisible();
      await expect(khataSummary(page)).toBeVisible();
      const receipts = page.getByRole('listitem').filter({ hasText: String(main.receipt) });
      await expect(receipts.getByText(String(main.receipt), { exact: true })).toBeVisible();
      await receipts.scrollIntoViewIfNeeded();
      await expect(receipts).toBeInViewport();
      await expect(receipts.getByText(money(main.total), { exact: true })).toBeVisible();
      await expect(page.getByText(String(annex.receipt), { exact: true })).toHaveCount(0);
      await expect(page.getByText(`${annex.name} Family Khata`, { exact: true })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Your receipts' })).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
        .toBeLessThanOrEqual(0);
    });

    await test.step('Refuse a non-photo file, then accept the synthetic PNG for review', async () => {
      const input = page.getByLabel('Prescription photo');
      const send = page.getByRole('button', { name: 'Send prescription' });
      await expect(send).toBeDisabled();
      await input.setInputFiles({
        name: 'not-a-photo.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Synthetic non-photo fixture'),
      });
      await send.click();
      await expect(page.getByRole('main').getByRole('alert')).toHaveText(
        'Choose a PNG, JPEG or WebP photo.'
      );
      await expect(page.getByText('Requests you send appear here.')).toBeVisible();
      expect((await portalState(pool, journey)).requests).toEqual([]);

      await input.setInputFiles({
        name: 'synthetic-prescription.png',
        mimeType: 'image/png',
        buffer: photo,
      });
      await page.getByLabel('Note for the pharmacist (optional)').fill(note);
      await send.click();
      await expect(page.getByRole('main').getByRole('status')).toHaveText(
        'Prescription sent. A pharmacist will check it before your order is prepared.'
      );
      const pending = page.getByRole('listitem').filter({ hasText: 'Prescription order' });
      await expect(pending.getByText('Waiting for the pharmacy', { exact: true })).toBeVisible();
      await expect(pending).toHaveCount(1);

      await page.reload();
      await expect(pending.getByText('Waiting for the pharmacy', { exact: true })).toBeVisible();
    });

    const requestId =
      await test.step('Check the pending request and unchanged stock and money', async () => {
        const persisted = await portalState(pool, journey);
        expect(persisted).toEqual({
          sessions: [
            {
              branchId: main.id,
              customerId: journey.customerId,
              linkId: journey.linkId,
              revoked: false,
            },
          ],
          requests: [
            {
              id: expect.any(String),
              branchId: main.id,
              customerId: journey.customerId,
              kind: 'RX_ORDER',
              status: 'PENDING',
              note,
              prescriptionFileRef: expect.stringMatching(
                /^\/api\/pharmacy\/prescription-files\?id=[0-9a-f-]{36}$/
              ),
              amountMinor: null,
              decidedAt: null,
            },
          ],
          link: { otpFailedAttempts: 0, codeConsumed: true },
        });
        expect(await ledgerState(pool, journey)).toEqual(before);
        const request = persisted.requests[0];
        expect(await storedPhoto(journey, request.prescriptionFileRef)).toMatchObject({
          organizationId: journey.organizationId,
          uploadedByUserId: `portal-customer:${journey.customerId}`,
          contentType: 'image/png',
          dataBase64: photo.toString('base64'),
        });
        return request.id as string;
      });

    await test.step('Require the audit log to record the accepted upload', async () => {
      const entries = await requestAudit(pool, journey, requestId);
      // Develop persists the photo and RX_ORDER in customer-portal-http.ts:199–215,
      // but never writes the successful create event to the tenant audit log.
      test.fail(true, 'A successful portal prescription upload has no audit row on develop.');
      expect(entries).toEqual([{ targetId: requestId, operation: 'CREATE', outcome: 'SUCCESS' }]);
    });
  } finally {
    await pool.end();
  }
});

test('journey 24: the portal displays the linked branch khata account and balance', async ({
  page,
  baseURL,
}) => {
  const pool = journeyDatabase();
  try {
    const journey = await seedJourney(pool, baseURL!);
    const { main, annex } = journey;
    const [mainLedger, annexLedger] = await ledgerState(pool, journey);
    expect(mainLedger.khata).toEqual([{ amountMinor: main.khata, kind: 'CHARGE' }]);
    expect(annexLedger.khata).toEqual([{ amountMinor: annex.khata, kind: 'CHARGE' }]);
    await signIn(page, journey);

    const khata = khataSummary(page);
    await expect(khata).toBeVisible();
    const displayed = await khata.innerText();
    const linkedAccount = page.getByText(`${main.name} Family Khata`, { exact: true });
    const visible = await linkedAccount.isVisible();
    // Develop: the portal's "me" handler leaves app.current_branch_id unset, so
    // forced RLS hides the known family account. Keep both user assertions.
    test.fail(true, 'My pharmacy currently shows zero for a nonzero khata balance.');
    expect({ displayed, visible }).toEqual({
      displayed: expect.stringContaining(money(main.khata)),
      visible: true,
    });
  } finally {
    await pool.end();
  }
});
