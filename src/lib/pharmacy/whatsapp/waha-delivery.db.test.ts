// @vitest-environment node
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/pharmacy/whatsapp/webhook/route';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { decryptSecret } from '@/lib/secret-crypto';
import { claimMessageLog, sendClaimedMessage, type MessageLogEntry } from './message-log';
import { drainWahaDeferred, runDeferredSenderJob } from './waha-deferred';
import * as eligibility from './waha-deferred-eligibility';
import { processDueWhatsAppRefillReminders } from './refill-reminders';
import { processDueWhatsAppKhataReminders } from './khata-reminders';
import { mintHostedReceiptToken } from '../hosted-receipt';
import { WHATSAPP_REPLIES } from './messages';
import { guardedWahaSend } from './waha-policy';
import { prepareWahaSession, readWahaSession } from './waha-session';
import { WahaClient, WahaFailure, wahaMessageId } from './waha-client';
import { MockSmsProvider } from '../sms/provider';
import { portalCodeSender } from '../customer-portal';
import { createWhatsAppProvider, readWhatsAppConfig, bindWhatsAppTenant } from './provider';

vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async () => ({
    enabledModules: ['pharmacy-core', 'pharmacy-crm'],
  }),
}));

const phone = '12025550101';
const hiddenContact = '12345678@lid';
let hiddenResolved = false;
const secret = randomBytes(32).toString('hex');
let lastText: string | undefined;
let mode = 'ok',
  attempts = 0,
  lifecycle = 0;
const server = createServer(async (req, res) => {
  if (req.headers['x-api-key'] !== secret) {
    res.writeHead(401).end();
    return;
  }
  const path = new URL(req.url!, 'http://localhost').pathname;
  if (path.includes('/lids/')) {
    res.end(JSON.stringify({ lid: hiddenContact, pn: hiddenResolved ? phone + '@c.us' : null }));
    return;
  }
  if (path === '/api/contacts/check-exists') {
    if (hiddenResolved) {
      res.end(JSON.stringify({ numberExists: true, chatId: hiddenContact, pn: phone + '@c.us' }));
      return;
    }
    res.end(JSON.stringify({ numberExists: mode !== 'absent', chatId: phone + '@c.us' }));
    return;
  }
  if (path === '/api/sendText') {
    attempts++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    lastText = (JSON.parse(Buffer.concat(chunks).toString()) as { text?: string }).text;
    if (mode === 'ambiguous') {
      req.socket.destroy();
      return;
    }
    if (mode === '463' || mode === '475') {
      res.writeHead(500).end(
        JSON.stringify({
          exception: { message: 'server returned error ' + mode },
          request: { body: { text: 'private synthetic payload' } },
        })
      );
      return;
    }
    res.end(JSON.stringify({ id: randomUUID() }));
    return;
  }
  lifecycle++;
  res.writeHead(404).end();
});
const url = process.env.TEST_DATABASE_URL;
async function fixture() {
  const org = 'waha_' + randomUUID(),
    patient = randomUUID(),
    customer = randomUUID();
  const localHour = new Date().getUTCHours();
  const offset = ((12 - localHour + 36) % 24) - 12;
  const zone = offset === 0 ? 'UTC' : 'Etc/GMT' + (offset > 0 ? '-' : '+') + Math.abs(offset);
  const row = await withTenantDb(org, async (db) => {
    const [role] = await db.$queryRaw<
      { safe: boolean }[]
    >`SELECT NOT rolsuper AND NOT rolbypassrls AS safe FROM pg_roles WHERE rolname=current_user`;
    expect(role.safe).toBe(true);
    await db.organization.create({
      data: {
        id: org,
        slug: org,
        displayName: 'Synthetic pharmacy',
        legalName: 'Synthetic pharmacy',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        timezone: zone,
      },
    });
    await db.pharmacyPatient.create({
      data: { id: patient, organizationId: org, displayName: 'Synthetic patient', phone },
    });
    await db.pharmacyCustomer.create({
      data: {
        id: customer,
        organizationId: org,
        patientId: patient,
        displayName: 'Synthetic customer',
        whatsappOptIn: true,
      },
    });
    await prepareWahaSession(db, org, secret);
    await db.$executeRaw`UPDATE pharmacy_waha_sessions SET status='WORKING',"perDay"=10 WHERE "organizationId"=${org}`;
    return (await readWahaSession(db, org))!;
  });
  return { org, customer, row, zone };
}
async function webhook(
  row: Awaited<ReturnType<typeof fixture>>['row'],
  data: object,
  requestId = randomUUID(),
  stamp = Date.now(),
  key = decryptSecret(row.encryptedWebhookSecret)
) {
  const raw = JSON.stringify(data);
  const response = await POST(
    new Request(
      'http://localhost/api/pharmacy/whatsapp/webhook?endpoint=' + encodeURIComponent(row.selector),
      {
        method: 'POST',
        headers: {
          'x-webhook-hmac-algorithm': 'sha512',
          'x-webhook-hmac': createHmac('sha512', key).update(raw).digest('hex'),
          'x-webhook-request-id': requestId,
          'x-webhook-timestamp': String(stamp),
        },
        body: raw,
      }
    )
  );
  return response.status;
}
describe.skipIf(!url)('WAHA business entry points on PostgreSQL 16', () => {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', url);
    vi.stubEnv('PHARMACY_WHATSAPP_PROVIDER', 'waha');
    vi.stubEnv('PHARMACY_WAHA_REFILL_EN', 'Your refill is due on {{1}}.');
    vi.stubEnv('PHARMACY_WHATSAPP_REMINDER_LEAD_DAYS', '3');
    vi.stubEnv('PHARMACY_WHATSAPP_TEMPLATE_LANGUAGE', 'en');
    vi.stubEnv('PHARMACY_WAHA_KHATA_EN', 'Dear {{1}}, your overdue balance is {{2}}.');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('missing port');
    vi.stubEnv('PHARMACY_WAHA_BASE_URL', 'http://127.0.0.1:' + addr.port);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it('accepts 500 signed events from one IP across ten businesses and protects STOP at the tenant limit', async () => {
    const businesses = await Promise.all(Array.from({ length: 10 }, fixture));
    const statusEvent = (row: Awaited<ReturnType<typeof fixture>>['row']) => ({
      event: 'session.status',
      session: row.sessionName,
      id: randomUUID(),
      timestamp: Date.now(),
      payload: { name: row.sessionName, status: 'WORKING' },
    });
    const statuses: number[] = [];
    for (const { row } of businesses)
      for (let index = 0; index < 50; index++) statuses.push(await webhook(row, statusEvent(row)));
    expect(statuses).toEqual(Array<number>(500).fill(200));
    const { org, row, customer } = businesses[0];
    for (let index = 0; index < 50; index++) expect(await webhook(row, statusEvent(row))).toBe(200);
    expect(await webhook(row, statusEvent(row))).toBe(429);
    expect(await webhook(businesses[1].row, statusEvent(businesses[1].row))).toBe(200);
    expect(
      await webhook(row, {
        ...statusEvent(row),
        event: 'message',
        payload: {
          fromMe: false,
          id: randomUUID(),
          from: phone + '@c.us',
          body: 'STOP',
          timestamp: Math.floor(Date.now() / 1000),
        },
      })
    ).toBe(200);
    expect(
      await withTenantDb(
        org,
        async (db) =>
          (await db.pharmacyCustomer.findUniqueOrThrow({ where: { id: customer } })).whatsappOptIn
      )
    ).toBe(false);
  }, 45_000);

  it('logs an unresolved hidden contact and applies a previously signed STOP when the number resolves', async () => {
    const { org, row, customer } = await fixture();
    const optedIn = () =>
      withTenantDb(
        org,
        async (db) =>
          (await db.pharmacyCustomer.findUniqueOrThrow({ where: { id: customer } })).whatsappOptIn
      );
    const event = {
      event: 'message',
      id: randomUUID(),
      session: row.sessionName,
      timestamp: Date.now(),
      payload: {
        fromMe: false,
        id: randomUUID(),
        from: hiddenContact,
        body: 'STOP',
        timestamp: Math.floor(Date.now() / 1000),
      },
    };
    try {
      expect(await webhook(row, event)).toBe(200);
      expect(await optedIn()).toBe(true);
      hiddenResolved = true;
      const before = attempts;
      await expect(
        guardedWahaSend(org, phone, 'test', { text: 'Synthetic notice' })
      ).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
      expect(attempts).toBe(before);
      expect(
        await webhook(row, {
          ...event,
          id: randomUUID(),
          payload: { ...event.payload, id: randomUUID(), body: 'Synthetic follow-up' },
        })
      ).toBe(200);
      expect(await optedIn()).toBe(false);
      const [entry] = await withTenantDb(
        org,
        (db) => db.$queryRaw<{ contact: boolean; applied: boolean }[]>`
        SELECT length("hiddenContactKey")=64 AS contact, "hiddenStopApplied" AS applied
        FROM pharmacy_waha_events WHERE "organizationId"=${org} AND "hiddenStopAt" IS NOT NULL`
      );
      expect(entry).toEqual({ contact: true, applied: true });
    } finally {
      hiddenResolved = false;
    }
  });

  async function timedQueue(dayCap = 50) {
    const { org, customer } = await fixture();
    await withTenantDb(org, async (db) => {
      await db.organization.update({ where: { id: org }, data: { timezone: 'UTC' } });
      const { patientId } = await db.pharmacyCustomer.findUniqueOrThrow({
        where: { id: customer },
      });
      await db.patientConsent.create({
        data: {
          organizationId: org,
          patientId,
          granted: true,
          version: 1,
          purpose: 'REMINDERS',
          channel: 'WHATSAPP',
          recordedByUserId: 'synthetic',
          recordedAt: new Date('2026-11-20'),
        },
      });
      await db.pharmacyMessageLog.create({
        data: {
          organizationId: org,
          customerId: customer,
          direction: 'INBOUND',
          kind: 'OPT_IN',
          status: 'RECEIVED',
          dedupeKey: randomUUID(),
        },
      });
      await db.$executeRaw`UPDATE pharmacy_waha_sessions SET "perDay"=${dayCap} WHERE "organizationId"=${org}`;
    });
    return {
      org,
      customer,
      async claim(kind: 'REFILL_REMINDER' | 'BACK_IN_STOCK', now: Date) {
        const entry: MessageLogEntry = {
          organizationId: org,
          customerId: customer,
          kind,
          dedupeKey: randomUUID(),
        };
        const id = (await claimMessageLog({ ...entry, status: 'PENDING', direction: 'OUTBOUND' }))!;
        const purpose = kind === 'REFILL_REMINDER' ? 'refillReminder' : 'backInStock';
        const result = await sendClaimedMessage(entry, id, () =>
          guardedWahaSend(org, phone, purpose, { text: 'Synthetic notice' }, now)
        );
        return { id, result };
      },
      log(id: string) {
        return withTenantDb(org, (db) =>
          db.pharmacyMessageLog.findUniqueOrThrow({ where: { id } })
        );
      },
    };
  }

  async function withFixtureBranch<T>(
    org: string,
    run: (db: import('@/lib/tenancy/scoped-db').ScopedDb, id: string) => Promise<T>
  ) {
    return withTenantDb(org, async (db) => {
      const branch = await db.pharmacyBranch.upsert({
        where: { id: org },
        update: {},
        create: {
          id: org,
          organizationId: org,
          name: 'Synthetic branch',
          code: 'fixture',
          addressLine: '1 Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${branch.id},true)`;
      return run(db, branch.id);
    });
  }

  async function catalogFixture(
    db: import('@/lib/tenancy/scoped-db').ScopedDb,
    organizationId: string
  ) {
    const medicine = await db.medicine.create({
      data: {
        organizationId: organizationId,
        productName: `Synthetic medicine ${randomUUID()}`,
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        otc: true,
        presentations: {
          create: { organizationId: organizationId, presentation: 'Tablet', dosageForm: 'TABLET' },
        },
      },
      include: { presentations: true },
    });
    const pack = await db.packLevel.create({
      data: {
        organizationId: organizationId,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `UNIT-${randomUUID()}`,
        version: 1,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        level: 'UNIT',
        unitsPerParent: 1,
      },
    });
    return { medicine, pack };
  }
  async function holdFixture(
    queue: Awaited<ReturnType<typeof timedQueue>>,
    kind: 'KHATA_REMINDER' | 'REFILL_REMINDER' | 'RECEIPT_LINK' | 'BACK_IN_STOCK',
    key: string,
    queuedAt: Date,
    body = 'Synthetic reminder'
  ) {
    const entry: MessageLogEntry = {
      organizationId: queue.org,
      branchId: queue.org,
      customerId: queue.customer,
      kind,
      dedupeKey: key,
    };
    const id = (await claimMessageLog({ ...entry, status: 'PENDING', direction: 'OUTBOUND' }))!;
    await withTenantDb(queue.org, (db) =>
      db.pharmacyMessageLog.update({ where: { id }, data: { createdAt: queuedAt } })
    );
    const purpose = {
      KHATA_REMINDER: 'khataReminder',
      REFILL_REMINDER: 'refillReminder',
      RECEIPT_LINK: 'receiptLink',
      BACK_IN_STOCK: 'backInStock',
    }[kind];
    expect(
      await sendClaimedMessage(entry, id, () =>
        guardedWahaSend(queue.org, phone, purpose, { text: body }, queuedAt)
      )
    ).toBe('DEFERRED');
    return id;
  }

  async function overdueFixture(queue: Awaited<ReturnType<typeof timedQueue>>) {
    return withFixtureBranch(queue.org, async (db, branchId) => {
      const account = await db.pharmacyFamilyAccount.create({
        data: {
          organizationId: queue.org,
          branchId,
          displayName: 'Synthetic account',
          payerCustomerId: queue.customer,
        },
      });
      const member = await db.pharmacyFamilyMember.create({
        data: {
          organizationId: queue.org,
          branchId,
          familyAccountId: account.id,
          customerId: queue.customer,
        },
      });
      const charge = await db.pharmacyKhataEvent.create({
        data: {
          organizationId: queue.org,
          branchId,
          familyAccountId: account.id,
          memberId: member.id,
          kind: 'CHARGE',
          amountMinor: 50000,
          occurredAt: new Date('2026-11-28'),
          dueAt: new Date('2026-11-29'),
          actorId: 'fixture',
        },
      });
      return { account, charge };
    });
  }
  it.each([true, false])(
    'rechecks the disabled schedule after a single-account owner send %s',
    async (manual) => {
      const queue = await timedQueue();
      const { account } = await overdueFixture(queue);
      const now = new Date('2026-11-30T22:30:00Z');
      const config = bindWhatsAppTenant(readWhatsAppConfig(), queue.org);
      const provider = createWhatsAppProvider(config);
      vi.spyOn(provider, 'sendTemplate').mockImplementation(({ to }) =>
        guardedWahaSend(queue.org, to, 'khataReminder', { text: 'Synthetic reminder' }, now)
      );
      const result = await processDueWhatsAppKhataReminders({
        now,
        config,
        provider,
        account: manual
          ? { organizationId: queue.org, branchId: queue.org, familyAccountId: account.id }
          : undefined,
      });
      expect(result.held).toBe(1);
      await withFixtureBranch(queue.org, (db, id) =>
        db.pharmacyBranch.update({ where: { id }, data: { khataReminderEnabled: false } })
      );
      const before = attempts;
      const held = await withTenantDb(queue.org, (db) =>
        db.pharmacyMessageLog.findFirstOrThrow({ where: { status: 'DEFERRED' } })
      );
      await withTenantDb(queue.org, (db) =>
        db.pharmacyMessageLog.update({ where: { id: held.id }, data: { createdAt: now } })
      );
      await drainWahaDeferred(queue.org, ['KHATA_REMINDER'], 1, new Date('2026-12-01T09:00:00Z'));
      expect(attempts - before).toBe(manual ? 1 : 0);
      expect((await queue.log(held.id)).status).toBe(manual ? 'SENT' : 'CANCELLED_STALE');
    }
  );

  async function enableFixtureSms(queue: Awaited<ReturnType<typeof timedQueue>>, granted = true) {
    vi.stubEnv('PHARMACY_SMS_PROVIDER', 'mock');
    vi.stubEnv('PHARMACY_SMS_ORGANIZATION_ID', queue.org);
    if (!granted) return;
    await withTenantDb(queue.org, async (db) => {
      const { patientId } = await db.pharmacyCustomer.findUniqueOrThrow({
        where: { id: queue.customer },
      });
      await db.patientConsent.create({
        data: {
          organizationId: queue.org,
          patientId,
          granted,
          version: 1,
          purpose: 'REMINDERS',
          channel: 'SMS',
          recordedByUserId: 'synthetic',
          recordedAt: new Date('2026-11-20'),
        },
      });
    });
  }

  it.each([
    { scenario: 'delivered', smsConsent: true, expectedSms: 0 },
    { scenario: 'opted out', smsConsent: true, expectedSms: 0 },
    { scenario: 'absent', smsConsent: false, expectedSms: 0 },
    { scenario: 'absent', smsConsent: true, expectedSms: 1 },
  ])(
    'rechecks Khata language and consent on reconnect ($scenario, SMS consent $smsConsent)',
    async ({ scenario, smsConsent, expectedSms }) => {
      const queue = await timedQueue();
      const { org, customer } = queue;
      const { account } = await overdueFixture(queue);
      const optedOut = scenario === 'opted out';
      const absent = scenario === 'absent';
      const setStatus = (status: 'STOPPED' | 'WORKING') =>
        withTenantDb(org, (db) =>
          db.pharmacyWahaSession.update({ where: { organizationId: org }, data: { status } })
        );
      const send = vi.spyOn(WahaClient.prototype, 'send').mockResolvedValue({
        providerMessageId: wahaMessageId(randomUUID()),
        acceptedByProvider: true,
      });
      const sms = vi.spyOn(MockSmsProvider.prototype, 'send');
      if (absent) send.mockRejectedValue(new WahaFailure('NOT_ON_WHATSAPP', true));
      vi.stubEnv('PHARMACY_WAHA_KHATA_UR', '{{2}}، آپ کے ذمے {{1}} واجب الادا ہیں۔');
      vi.stubEnv('PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_UR_PARAMETERS', 'balance,name');
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-11-30T11:00:00Z'));
        await setStatus('STOPPED');
        const id = await holdFixture(
          queue,
          'KHATA_REMINDER',
          'khata:' + account.id + ':fixture',
          new Date(),
          'Dear Synthetic account, your overdue balance is 500.00.'
        );
        await withTenantDb(org, (db) =>
          db.pharmacyCustomer.update({
            where: { id: customer, preferredLanguage: 'en' },
            data: { preferredLanguage: 'ur', whatsappOptIn: !optedOut },
          })
        );
        await enableFixtureSms(queue, smsConsent);
        vi.setSystemTime(new Date('2026-11-30T11:02:00Z'));
        expect(await runDeferredSenderJob(['KHATA_REMINDER'], 1)).toMatchObject({ scanned: 0 });
        expect(await queue.log(id)).toMatchObject({
          status: 'DEFERRED',
          error: 'WAHA_WAIT_CONNECTION',
        });
        expect(send).not.toHaveBeenCalled();
        expect(sms).not.toHaveBeenCalled();

        await setStatus('WORKING');
        const result = await runDeferredSenderJob(['KHATA_REMINDER'], 1);
        expect(result).toMatchObject({
          scanned: 1,
          sent: scenario === 'delivered' ? 1 : 0,
          failed: absent ? 1 : 0,
          skippedNoConsent: optedOut ? 1 : 0,
          sms: { prepared: expectedSms },
        });
        expect(sms).toHaveBeenCalledTimes(expectedSms);
        if (expectedSms)
          expect(sms).toHaveBeenCalledWith({
            to: phone,
            body: expect.stringContaining('آپ کے فارمیسی کھاتے میں 500.00'),
          });
        if (optedOut) {
          expect(send).not.toHaveBeenCalled();
          expect(await queue.log(id)).toMatchObject({
            status: 'IGNORED',
            error: 'OPTED_OUT_BEFORE_SEND',
          });
          return;
        }
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][1]).toEqual({
          text: 'Synthetic account، آپ کے ذمے 500.00 واجب الادا ہیں۔',
        });
        expect(await queue.log(id)).toMatchObject(
          absent ? { status: 'FAILED', error: 'NOT_ON_WHATSAPP' } : { status: 'SENT', error: null }
        );
      } finally {
        send.mockRestore();
        sms.mockRestore();
        vi.useRealTimers();
        vi.stubEnv('PHARMACY_SMS_ORGANIZATION_ID', undefined);
        vi.stubEnv('PHARMACY_WAHA_KHATA_UR', undefined);
        vi.stubEnv('PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_UR_PARAMETERS', undefined);
      }
    }
  );

  it.each(['absent', 'ambiguous', 'no-consent', 'other-tenant', 'stale'])(
    'sends one permitted SMS only for a definitive deferred khata failure (%s)',
    async (scenario) => {
      const queue = await timedQueue();
      const family = await overdueFixture(queue);
      const key = 'khata:' + family.account.id + ':fixture';
      const id = await holdFixture(queue, 'KHATA_REMINDER', key, new Date('2026-11-30T22:30:00Z'));
      await enableFixtureSms(queue, scenario !== 'no-consent');
      if (scenario === 'other-tenant') vi.stubEnv('PHARMACY_SMS_ORGANIZATION_ID', randomUUID());
      if (scenario === 'stale')
        await withFixtureBranch(queue.org, (db, id) =>
          db.pharmacyBranch.update({ where: { id }, data: { khataReminderEnabled: false } })
        );
      const now = new Date('2026-12-01T09:00:00Z');
      mode = scenario === 'ambiguous' ? 'ambiguous' : 'absent';
      try {
        const workers = await Promise.all([
          drainWahaDeferred(queue.org, ['KHATA_REMINDER'], 1, now),
          drainWahaDeferred(queue.org, ['KHATA_REMINDER'], 1, now),
        ]);
        expect(workers.reduce((total, worker) => total + worker.scanned, 0)).toBe(1);
        expect(workers.reduce((total, worker) => total + worker.sms.prepared, 0)).toBe(
          scenario === 'absent' ? 1 : 0
        );
        const second = await drainWahaDeferred(queue.org, ['KHATA_REMINDER'], 1, now);
        expect(second.scanned).toBe(0);
        const row = await queue.log(id);
        expect(row.status).toBe(
          scenario === 'stale' ? 'CANCELLED_STALE' : scenario === 'ambiguous' ? 'PENDING' : 'FAILED'
        );
        const sms = await withTenantDb(queue.org, (db) =>
          db.pharmacyMessageLog.findMany({ where: { channel: 'SMS', customerId: queue.customer } })
        );
        expect(sms).toHaveLength(scenario === 'absent' ? 1 : 0);
        if (scenario === 'absent')
          expect(sms[0]).toMatchObject({
            status: 'IGNORED',
            error: 'MOCK_PREPARED',
            dedupeKey: 'sms:' + key,
          });
      } finally {
        mode = 'ok';
        vi.stubEnv('PHARMACY_SMS_ORGANIZATION_ID', undefined);
      }
    }
  );

  it.each([50000, 20000])(
    'refreshes an overnight khata hold after payment of %s at 08:45',
    async (paid) => {
      const queue = await timedQueue();
      const family = await overdueFixture(queue);
      const held = await holdFixture(
        queue,
        'KHATA_REMINDER',
        'khata:' + family.account.id + ':fixture',
        new Date('2026-11-30T22:30:00Z')
      );
      await withFixtureBranch(queue.org, (db, branchId) =>
        db.pharmacyKhataEvent.create({
          data: {
            organizationId: queue.org,
            branchId,
            familyAccountId: family.account.id,
            kind: 'PAYMENT',
            amountMinor: paid,
            settlesChargeId: family.charge.id,
            occurredAt: new Date('2026-12-01T08:45:00Z'),
            actorId: 'fixture',
          },
        })
      );
      const before = attempts;
      await drainWahaDeferred(queue.org, ['KHATA_REMINDER'], 1, new Date('2026-12-01T09:00:00Z'));
      if (paid === 50000) {
        expect(attempts).toBe(before);
        expect(await queue.log(held)).toMatchObject({
          status: 'CANCELLED_STALE',
          error: 'WAHA_KHATA_NO_OVERDUE_BALANCE',
        });
      } else {
        expect(attempts - before).toBe(1);
        expect(await queue.log(held)).toMatchObject({ status: 'SENT' });
        expect(lastText).toContain('300.00');
      }
    }
  );

  it.each([true, false])(
    'rechecks a held restock notification with withdrawn interest %s',
    async (withdrawn) => {
      const queue = await timedQueue();
      const now = new Date('2026-11-30T08:30:00Z');
      const { interest, notice } = await withFixtureBranch(queue.org, async (db, branchId) => {
        const customer = await db.pharmacyCustomer.findUniqueOrThrow({
          where: { id: queue.customer },
        });
        const consent = await db.patientConsent.findFirstOrThrow({
          where: { patientId: customer.patientId },
        });
        const { medicine, pack } = await catalogFixture(db, queue.org);
        const location = await db.pharmacyStockLocation.create({
          data: {
            organizationId: queue.org,
            branchId,
            code: `MAIN-${randomUUID()}`,
            name: 'Main',
            kind: 'STORE',
          },
        });
        const expiresAt = new Date('2028-01-01');
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            organizationId: queue.org,
            medicineId: medicine.id,
            batchNumber: `B-${randomUUID()}`,
            expiresAt,
            expiryPrecision: 'DAY',
          },
        });
        const lot = await db.pharmacyInventoryLot.create({
          data: {
            organizationId: queue.org,
            branchId,
            manufacturingBatchId: batch.id,
            packLevelId: pack.id,
            unitsPerPack: 1,
            supplierName: 'Supplier',
            supplierInvoiceRef: `INV-${randomUUID()}`,
            unitCostMinor: 10,
            printedMrpMinor: 100,
            receivedExpiresAt: expiresAt,
            receivedExpiryPrecision: 'DAY',
            receivedAt: new Date('2025-12-01T00:00:00.000Z'),
          },
        });
        await db.pharmacyStockMovement.create({
          data: {
            organizationId: queue.org,
            branchId,
            inventoryLotId: lot.id,
            stockLocationId: location.id,
            kind: 'RECEIPT',
            disposition: 'AVAILABLE',
            quantityUnits: 12,
            sealedPackDelta: 12,
            looseUnitDelta: 0,
            actorId: 'fixture',
            idempotencyKey: `receipt-${randomUUID()}`,
            occurredAt: new Date('2025-12-01T00:00:00.000Z'),
          },
        });
        const demand = await db.unfulfilledDemandEvent.create({
          data: {
            organizationId: queue.org,
            branchId,
            requestedText: 'Synthetic item',
            saleUnit: 'UNIT',
            quantity: 1,
            reason: 'STOCKOUT',
            inventoryRuleSnapshot: {},
            capturedByUserId: 'fixture',
          },
        });
        const interest = await db.pharmacyRestockInterest.create({
          data: {
            organizationId: queue.org,
            branchId,
            demandEventId: demand.id,
            patientId: customer.patientId,
            quantityUnits: 1,
            status: 'NOTIFIED',
            channel: 'WHATSAPP',
            createdByUserId: 'fixture',
            createdAt: now,
          },
        });
        const notice = await db.pharmacyRestockNotification.create({
          data: {
            organizationId: queue.org,
            branchId,
            interestId: interest.id,
            channel: 'WHATSAPP',
            destination: 'synthetic',
            consentId: consent.id,
            inventoryLotId: lot.id,
            idempotencyKey: randomUUID(),
          },
        });
        return { interest, notice };
      });
      const held = await holdFixture(queue, 'BACK_IN_STOCK', 'back-in-stock:' + notice.id, now);
      if (withdrawn)
        await withFixtureBranch(queue.org, (db) =>
          db.pharmacyRestockInterest.update({
            where: { id: interest.id },
            data: { status: 'OPTED_OUT' },
          })
        );
      const before = attempts;
      await drainWahaDeferred(queue.org, ['BACK_IN_STOCK'], 1, new Date('2026-11-30T09:00:00Z'));
      if (!withdrawn) {
        expect(attempts).toBe(before + 1);
        expect((await queue.log(held)).status).toBe('SENT');
        return;
      }
      expect(attempts).toBe(before);
      expect(await queue.log(held)).toMatchObject({
        status: 'CANCELLED_STALE',
        error: 'WAHA_RESTOCK_NOT_OPEN',
      });
    }
  );

  async function receiptFixture(queue: Awaited<ReturnType<typeof timedQueue>>, now: Date) {
    const { token, tokenHash } = mintHostedReceiptToken();
    const receipt = await withFixtureBranch(queue.org, async (db, branchId) => {
      const sale = await db.pharmacySale.create({
        data: {
          organizationId: queue.org,
          branchId,
          customerId: queue.customer,
          status: 'COMPLETED',
          createdByUserId: 'fixture',
          completedAt: now,
          receiptNumber: 42,
        },
      });
      return db.pharmacyHostedReceipt.create({
        data: {
          organizationId: queue.org,
          branchId,
          customerId: queue.customer,
          saleId: sale.id,
          tokenHash,
          // Pin createdAt to the fixture clock: the expiry check compares it with expiresAt.
          createdAt: now,
          expiresAt: new Date(+now + 86400000),
          rxProtected: false,
          createdByUserId: 'fixture',
        },
      });
    });
    const body = 'Your receipt: https://fixture.invalid/receipt/' + token;
    const held = await holdFixture(
      queue,
      'RECEIPT_LINK',
      'receipt-link:' + receipt.saleId + ':2026-11-30',
      now,
      body
    );
    return { held, receipt, body };
  }

  it.each([true, false])('rechecks a held receipt with revoked link %s', async (revoked) => {
    const queue = await timedQueue();
    const now = new Date('2026-11-30T09:00:00Z');
    expect((await queue.claim('REFILL_REMINDER', now)).result).toBe('SENT');
    const { held, receipt } = await receiptFixture(queue, now);
    if (revoked)
      await withFixtureBranch(queue.org, (db) =>
        db.pharmacyHostedReceipt.update({ where: { id: receipt.id }, data: { revokedAt: now } })
      );
    const before = attempts;
    await drainWahaDeferred(queue.org, ['RECEIPT_LINK'], 1, new Date(+now + 60000));
    expect(attempts - before).toBe(revoked ? 0 : 1);
    expect(await queue.log(held)).toMatchObject(
      revoked
        ? { status: 'CANCELLED_STALE', error: 'WAHA_RECEIPT_NO_LONGER_VALID' }
        : { status: 'SENT' }
    );
  });

  it.each(['ok', 'absent', 'reversed'])(
    'rechecks a disconnected refill capture after reconnection (%s)',
    async (scenario) => {
      const queue = await timedQueue();
      const now = new Date('2026-11-30T08:30:00Z');
      const dueAt = new Date('2026-12-01T08:30:00Z');
      const dispensedAt = new Date('2026-11-28T08:30:00Z');
      const capture = await withFixtureBranch(queue.org, async (db, branchId) => {
        const { medicine } = await catalogFixture(db, queue.org);
        const { patientId } = await db.pharmacyCustomer.findUniqueOrThrow({
          where: { id: queue.customer },
        });
        const consent = await db.patientConsent.findFirstOrThrow({ where: { patientId } });
        const prescriber = await db.pharmacyPrescriber.create({
          data: {
            organizationId: queue.org,
            name: 'Synthetic prescriber',
            registrationNumber: 'fixture',
          },
        });
        const prescription = await db.prescription.create({
          data: {
            organizationId: queue.org,
            patientId,
            prescriberId: prescriber.id,
            sourceKind: 'PAPER_IMAGE',
            sourceFileRef: 'synthetic',
            validFrom: dispensedAt,
            validUntil: dueAt,
            capturedByUserId: 'fixture',
          },
        });
        const line = await db.prescriptionLine.create({
          data: {
            organizationId: queue.org,
            prescriptionId: prescription.id,
            lineNumber: 1,
            medicineId: medicine.id,
            presentationId: medicine.presentations[0]!.id,
            authorizedCanonicalUnits: 3,
            directions: 'one tablet once daily',
          },
        });
        const fill = await db.prescriptionFill.create({
          data: {
            organizationId: queue.org,
            branchId,
            prescriptionLineId: line.id,
            fillSequence: 1,
            quantityCanonicalUnits: 3,
            dispensedByUserId: 'fixture',
            dispensedAt,
            ...(scenario === 'reversed' ? { reversedAt: now, reversedByUserId: 'fixture' } : {}),
            idempotencyKey: randomUUID(),
          },
        });
        return db.pharmacyRefillReminderCapture.create({
          data: {
            organizationId: queue.org,
            branchId,
            patientId,
            prescriptionFillId: fill.id,
            channel: 'WHATSAPP',
            consentEventId: consent.id,
            medicineName: medicine.productName,
            strength: 'synthetic',
            dosageForm: 'TABLET',
            directionsEnglish: 'one tablet once daily',
            directionsUrdu: 'synthetic',
            quantityDispensed: 3,
            dosesPerDay: 1,
            expectedExhaustionAt: dueAt,
            reminderAt: now,
            capturedByUserId: 'fixture',
            idempotencyKey: randomUUID(),
          },
        });
      });
      const setStatus = (status: 'STOPPED' | 'WORKING') =>
        withTenantDb(
          queue.org,
          (db) =>
            db.$executeRaw`UPDATE pharmacy_waha_sessions SET status=${status} WHERE "organizationId"=${queue.org}`
        );
      const before = attempts;
      await setStatus('STOPPED');
      expect(await processDueWhatsAppRefillReminders({ now, limit: 1 })).toMatchObject({
        configured: true,
        scanned: 0,
        sent: 0,
        failed: 0,
      });
      expect(
        await withTenantDb(queue.org, (db) =>
          db.pharmacyMessageLog.count({ where: { refillCaptureId: capture.id } })
        )
      ).toBe(0);
      expect(attempts).toBe(before);

      await setStatus('WORKING');
      if (scenario === 'reversed') {
        // Model an already queued reminder after its sale was voided. Neither
        // fresh discovery nor an old deferred claim can send for this fill.
        expect(await processDueWhatsAppRefillReminders({ now, limit: 1 })).toMatchObject({
          scanned: 0,
        });
        const id = await holdFixture(queue, 'REFILL_REMINDER', randomUUID(), now);
        await withTenantDb(queue.org, (db) =>
          db.pharmacyMessageLog.update({
            where: { id },
            data: { refillCaptureId: capture.id, dueDate: '2026-12-01' },
          })
        );
        await drainWahaDeferred(
          queue.org,
          ['REFILL_REMINDER'],
          1,
          new Date('2026-11-30T09:00:00Z')
        );
        expect((await queue.log(id)).status).toBe('CANCELLED_STALE');
        expect(attempts).toBe(before);
        return;
      }
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      try {
        expect(await processDueWhatsAppRefillReminders({ now, limit: 1 })).toMatchObject({
          scanned: 1,
          held: 1,
          sent: 0,
          failed: 0,
        });
      } finally {
        vi.useRealTimers();
      }
      const held = await withTenantDb(queue.org, (db) =>
        db.pharmacyMessageLog.findFirstOrThrow({ where: { refillCaptureId: capture.id } })
      );
      expect(held).toMatchObject({ status: 'DEFERRED', error: 'WAHA_QUIET_HOURS' });
      expect(attempts).toBe(before);
      const opensAt = new Date('2026-11-30T09:00:00Z');
      if (scenario !== 'ok') {
        await enableFixtureSms(queue);
        mode = 'absent';
        try {
          const result = await drainWahaDeferred(queue.org, ['REFILL_REMINDER'], 1, opensAt);
          expect(result.sms.prepared).toBe(1);
          expect((await queue.log(held.id)).status).toBe('FAILED');
          expect(attempts).toBe(before);
        } finally {
          mode = 'ok';
          vi.stubEnv('PHARMACY_SMS_ORGANIZATION_ID', undefined);
        }
        return;
      }
      expect(await drainWahaDeferred(queue.org, ['REFILL_REMINDER'], 1, opensAt)).toMatchObject({
        sent: 1,
      });
      expect((await queue.log(held.id)).status).toBe('SENT');
      expect(attempts).toBe(before + 1);
      expect(lastText).toBe('Your refill is due on 2026-12-01.');
    }
  );

  it.each([true, false])(
    'rechecks a held refill with cancelled subscription %s',
    async (cancelled) => {
      const queue = await timedQueue();
      const now = new Date('2026-11-30T08:30:00Z');
      const dueAt = new Date('2026-12-01T12:00:00Z');
      const { cycle, subscription } = await withFixtureBranch(queue.org, async (db, branchId) => {
        const { medicine, pack } = await catalogFixture(db, queue.org);
        await db.organizationDepartment.create({
          data: { organizationId: queue.org, key: 'Pharmacy', name: 'Pharmacy' },
        });
        const actor = await db.user.create({
          data: {
            organizationId: queue.org,
            email: queue.org + '@example.invalid',
            name: 'Fixture',
            title: 'Fixture',
            department: 'Pharmacy',
          },
        });
        const subscription = await db.pharmacyRefillSubscription.create({
          data: {
            organizationId: queue.org,
            branchId,
            customerId: queue.customer,
            medicineId: medicine.id,
            presentationId: medicine.presentations[0]!.id,
            packLevelId: pack.id,
            packsPerCycle: 1,
            cycleDays: 30,
            reminderLeadDays: 3,
            fulfillment: 'COLLECT',
            paymentMode: 'PREPAY',
            nextDueAt: dueAt,
            createdByUserId: actor.id,
          },
        });
        const cycle = await db.pharmacyRefillSubscriptionCycle.create({
          data: {
            organizationId: queue.org,
            branchId,
            subscriptionId: subscription.id,
            dueAt,
            canonicalUnits: 1,
            requiresPharmacist: false,
            status: 'RESERVED',
            openedByUserId: actor.id,
          },
        });
        return { cycle, subscription };
      });
      const held = await holdFixture(
        queue,
        'REFILL_REMINDER',
        'refill-subscription:' + cycle.id,
        now
      );
      if (cancelled)
        await withFixtureBranch(queue.org, (db) =>
          db.pharmacyRefillSubscription.update({
            where: { id: subscription.id },
            data: { status: 'CANCELLED', cancelledAt: now },
          })
        );
      const before = attempts;
      await drainWahaDeferred(queue.org, ['REFILL_REMINDER'], 1, new Date('2026-11-30T09:00:00Z'));
      expect(attempts - before).toBe(cancelled ? 0 : 1);
      expect(await queue.log(held)).toMatchObject(
        cancelled
          ? { status: 'CANCELLED_STALE', error: 'WAHA_REFILL_NO_LONGER_DUE' }
          : { status: 'SENT' }
      );
    }
  );

  it('reports an opted-out deferred customer as ignored and never held', async () => {
    const queue = await timedQueue();
    await withFixtureBranch(queue.org, async () => undefined);
    const id = await holdFixture(
      queue,
      'BACK_IN_STOCK',
      'back-in-stock:ignored-fixture',
      new Date('2026-11-30T08:00:00Z')
    );
    await withTenantDb(queue.org, (db) =>
      db.pharmacyCustomer.update({ where: { id: queue.customer }, data: { whatsappOptIn: false } })
    );
    const before = attempts;
    const summary = await drainWahaDeferred(
      queue.org,
      ['BACK_IN_STOCK'],
      1,
      new Date('2026-11-30T09:00:00Z')
    );
    expect(attempts).toBe(before);
    expect(summary).toMatchObject({ held: 0, failed: 0, skippedNoConsent: 1 });
    expect(await queue.log(id)).toMatchObject({
      status: 'IGNORED',
      error: 'OPTED_OUT_BEFORE_SEND',
    });
  });

  it('purges encrypted phone, wording and PDF at expiry through the scheduler after disconnect', async () => {
    const queue = await timedQueue();
    const now = new Date();
    const started = new Date(+now - 11 * 60000);
    await withFixtureBranch(queue.org, async () => undefined);
    await withTenantDb(
      queue.org,
      (db) =>
        db.$executeRaw`UPDATE pharmacy_waha_sessions SET status='STOPPED' WHERE "organizationId"=${queue.org}`
    );
    const entry: MessageLogEntry = {
      organizationId: queue.org,
      branchId: queue.org,
      customerId: queue.customer,
      kind: 'RECEIPT_LINK',
      dedupeKey: randomUUID(),
    };
    const id = (await claimMessageLog({ ...entry, status: 'PENDING', direction: 'OUTBOUND' }))!;
    await withTenantDb(queue.org, (db) =>
      db.pharmacyMessageLog.update({ where: { id }, data: { createdAt: started } })
    );
    const before = attempts;
    expect(
      await sendClaimedMessage(entry, id, () =>
        guardedWahaSend(
          queue.org,
          phone,
          'receiptLink',
          {
            bytes: Buffer.from('synthetic PDF'),
            mime: 'application/pdf',
            caption: 'Synthetic receipt',
          },
          started
        )
      )
    ).toBe('DEFERRED');
    const stored = () =>
      withTenantDb(queue.org, (db) =>
        db.pharmacyWahaAttempt.count({
          where: {
            organizationId: queue.org,
            deferredLogId: id,
            encryptedDeferredPayload: { not: null },
          },
        })
      );
    expect(await stored()).toBe(1);
    await runDeferredSenderJob(['RECEIPT_LINK'], 1);
    expect(await stored()).toBe(0);
    expect(await queue.log(id)).toMatchObject({
      status: 'FAILED',
      error: 'WAHA_RECEIPT_EXPIRED',
      earliestSendAt: null,
    });
    expect(attempts).toBe(before);
  });

  it('expires a 25-hour-old held notice without attempting a send', async () => {
    const queue = await timedQueue();
    await withFixtureBranch(queue.org, async () => undefined);
    const held = await holdFixture(
      queue,
      'BACK_IN_STOCK',
      'back-in-stock:expired-fixture',
      new Date('2026-11-30T08:00:00Z')
    );
    const before = attempts;
    await drainWahaDeferred(queue.org, ['BACK_IN_STOCK'], 1, new Date('2026-12-01T09:00:00Z'));
    expect(attempts).toBe(before);
    expect(await queue.log(held)).toMatchObject({
      status: 'EXPIRED',
      error: 'WAHA_DEFERRED_EXPIRED',
    });
  });

  it('sends a customer-requested receipt ahead of 100 held reminders at the daily cap', async () => {
    const queue = await timedQueue(1);
    const first = new Date('2026-11-30T09:00:00Z');
    expect((await queue.claim('REFILL_REMINDER', first)).result).toBe('SENT');
    await withTenantDb(
      queue.org,
      (db) => db.$executeRaw`
      INSERT INTO pharmacy_message_logs (id,"organizationId",kind,status,direction,"dedupeKey","updatedAt")
      SELECT ${queue.org} || '-synthetic-' || n, ${queue.org}, 'REFILL_REMINDER','DEFERRED','OUTBOUND',
        'synthetic-' || n, now() FROM generate_series(1,100) n
      ON CONFLICT (id) DO NOTHING`
    );
    const before = attempts;
    const receipt = guardedWahaSend(
      queue.org,
      phone,
      'receiptLink',
      { text: 'Synthetic receipt' },
      new Date(+first + 60_000)
    );
    await expect(receipt).resolves.toMatchObject({ acceptedByProvider: true });
    expect(attempts - before).toBe(1);
  });

  it('drains a ready requested receipt before a hundred queued reminders and holds competing work', async () => {
    const queue = await timedQueue(250);
    const now = new Date('2026-11-30T09:00:00Z');
    const ready = new Date(+now + 60000);
    expect((await queue.claim('REFILL_REMINDER', now)).result).toBe('SENT');
    const reminders: string[] = [];
    for (let n = 0; n < 100; n++) {
      const { id, result } = await queue.claim('REFILL_REMINDER', now);
      expect(result).toBe('DEFERRED');
      reminders.push(id);
    }
    const { held, body } = await receiptFixture(queue, now);
    const before = attempts;
    const competitor = await queue.claim('REFILL_REMINDER', ready);
    expect(await queue.log(competitor.id)).toMatchObject({
      status: 'DEFERRED',
      error: 'WAHA_CUSTOMER_PRIORITY',
    });
    expect(attempts).toBe(before);
    expect(
      (await drainWahaDeferred(queue.org, ['REFILL_REMINDER', 'RECEIPT_LINK'], 1, ready)).sent
    ).toBe(1);
    expect(await queue.log(held)).toMatchObject({ status: 'SENT' });
    expect(lastText === body).toBe(true);
    expect(attempts).toBe(before + 1);
    expect(
      await withTenantDb(queue.org, (db) =>
        db.pharmacyMessageLog.count({ where: { id: { in: reminders }, status: 'DEFERRED' } })
      )
    ).toBe(100);
  }, 45000);

  it('sends fifty claimed refill reminders in order at one per minute', async () => {
    // These synthetic transport fixtures intentionally have no clinical source documents.
    const live = vi
      .spyOn(eligibility, 'refreshDeferredContent')
      .mockImplementation(async (_db, _org, _source, _patient, _now, content) => content);
    try {
      const queue = await timedQueue();
      const now = new Date('2026-11-30T09:00:00Z');
      const before = attempts;
      const held: string[] = [];
      expect((await queue.claim('REFILL_REMINDER', now)).result).toBe('SENT');
      for (let i = 0; i < 49; i++) {
        const item = await queue.claim('REFILL_REMINDER', now);
        expect(item.result).toBe('DEFERRED');
        held.push(item.id);
      }
      expect((await queue.log(held[0])).error).toBe('WAHA_MINUTE_CAP');
      for (const [index, id] of held.entries()) {
        const time = new Date(+now + (index + 1) * 60_000);
        expect((await drainWahaDeferred(queue.org, ['REFILL_REMINDER'], 1, time)).sent).toBe(1);
        expect((await queue.log(id)).status).toBe('SENT');
      }
      expect(attempts - before).toBe(50);
    } finally {
      live.mockRestore();
    }
  }, 45_000);

  it('holds restock until 09:00 and sends daily overflow the next day', async () => {
    // These synthetic transport fixtures intentionally have no clinical source documents.
    const live = vi
      .spyOn(eligibility, 'refreshDeferredContent')
      .mockImplementation(async (_db, _org, _source, _patient, _now, content) => content);
    try {
      const queue = await timedQueue(1);
      const queued = await queue.claim('BACK_IN_STOCK', new Date('2026-11-30T08:30:00Z'));
      expect(queued.result).toBe('DEFERRED');
      expect(await queue.log(queued.id)).toMatchObject({
        status: 'DEFERRED',
        error: 'WAHA_QUIET_HOURS',
        earliestSendAt: new Date('2026-11-30T09:00:00Z'),
      });
      expect(
        (
          await drainWahaDeferred(
            queue.org,
            ['BACK_IN_STOCK'],
            10,
            new Date('2026-11-30T08:59:00Z')
          )
        ).sent
      ).toBe(0);
      expect(
        (
          await drainWahaDeferred(
            queue.org,
            ['BACK_IN_STOCK'],
            10,
            new Date('2026-11-30T09:00:00Z')
          )
        ).sent
      ).toBe(1);
      const overflow = await queue.claim('BACK_IN_STOCK', new Date('2026-11-30T09:03:00Z'));
      expect(overflow.result).toBe('DEFERRED');
      expect(await queue.log(overflow.id)).toMatchObject({
        status: 'DEFERRED',
        error: 'WAHA_DAILY_CAP',
        earliestSendAt: new Date('2026-12-01T09:00:00Z'),
      });
      expect(
        (
          await drainWahaDeferred(
            queue.org,
            ['BACK_IN_STOCK'],
            10,
            new Date('2026-12-01T09:00:00Z')
          )
        ).sent
      ).toBe(1);
    } finally {
      live.mockRestore();
    }
  });

  it('verifies the signed business before dispatch, persists STOP once, and preserves distinct ordered acknowledgements', async () => {
    const a = await fixture(),
      b = await fixture();
    const event = {
      event: 'message',
      id: randomUUID(),
      session: a.row.sessionName,
      timestamp: Date.now(),
      payload: {
        fromMe: false,
        id: randomUUID(),
        from: phone + '@c.us',
        body: 'STOP',
        timestamp: Math.floor(Date.now() / 1000),
      },
    };
    expect(
      await webhook(
        b.row,
        event,
        randomUUID(),
        Date.now(),
        decryptSecret(a.row.encryptedWebhookSecret)
      )
    ).toBe(401);
    expect(await webhook(b.row, event)).toBe(400);
    expect(await webhook(a.row, event, randomUUID(), Date.now() - 600000)).toBe(401);
    const before = attempts;
    expect(await webhook(a.row, event)).toBe(200);
    expect(await webhook(a.row, { ...event, id: randomUUID() })).toBe(200);
    expect(attempts - before).toBe(1);
    expect(lastText).toBe(WHATSAPP_REPLIES.optedOut);
    const later = new Date(Date.now() + 180_000);
    await expect(
      guardedWahaSend(a.org, phone, 'consentReply', { text: 'Unrelated reply' }, later)
    ).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
    await expect(
      guardedWahaSend(a.org, phone, 'consentReply', { text: WHATSAPP_REPLIES.optedIn }, later)
    ).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
    await expect(
      guardedWahaSend(a.org, phone, 'refillReminder', { text: WHATSAPP_REPLIES.optedOut }, later)
    ).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
    expect(attempts - before).toBe(1);
    for (const [business, opted] of [
      [a, false],
      [b, true],
    ] as const) {
      const state = await withTenantDb(business.org, async (db) => ({
        customer: await db.pharmacyCustomer.findUniqueOrThrow({
          where: { id: business.customer },
          select: { whatsappOptIn: true },
        }),
        entries: await db.pharmacyMessageLog.count({ where: { kind: 'OPT_OUT' } }),
      }));
      expect(state.customer.whatsappOptIn).toBe(opted);
      expect(state.entries).toBe(opted ? 0 : 1);
    }
    const message = randomUUID(),
      request = randomUUID();
    const ack = (rank: number) => ({
      ...event,
      id: randomUUID(),
      event: 'message.ack',
      payload: { fromMe: true, id: message, ack: rank },
    });
    expect(await webhook(a.row, ack(2), request)).toBe(200);
    expect(await webhook(a.row, ack(3), request)).toBe(200);
    expect(await webhook(a.row, ack(2))).toBe(200);
    const result = await withTenantDb(a.org, (db) =>
      db.pharmacyMessageLog.create({
        data: {
          organizationId: a.org,
          direction: 'OUTBOUND',
          kind: 'RECEIPT_LINK',
          status: 'SENT',
          dedupeKey: randomUUID(),
          providerMessageId: wahaMessageId(message),
        },
        select: { wahaAck: true },
      })
    );
    expect(result.wahaAck).toBe(3);
  });
  it.each(['463', '475'])(
    'latches restriction %s without any lifecycle operation',
    async (code) => {
      const { org } = await fixture();
      mode = code;
      const before = attempts;
      await expect(
        guardedWahaSend(org, phone, 'test', { text: 'Synthetic notice' })
      ).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
      mode = 'ok';
      await expect(
        guardedWahaSend(org, phone, 'test', { text: 'Synthetic notice' })
      ).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
      expect((await withTenantDb(org, (db) => readWahaSession(db, org)))?.restrictionCode).toBe(
        Number(code)
      );
      expect(attempts - before).toBe(1);
      expect(lifecycle).toBe(0);
    }
  );
  it('requires consent and separate portal approval, and paces portal codes during quiet hours', async () => {
    const { org, customer } = await fixture(),
      before = attempts;
    const config = bindWhatsAppTenant(
      readWhatsAppConfig({
        PHARMACY_WHATSAPP_PROVIDER: 'waha',
        PHARMACY_WAHA_PORTAL_CODE_EN: 'Your sign-in code is {{1}}.',
      }),
      org
    );
    const send = portalCodeSender(config, createWhatsAppProvider(config), org);
    const input = {
      to: phone,
      otp: randomBytes(4).readUInt32LE().toString().slice(-6),
      body: 'unused',
    };
    await expect(send(input)).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
    await withTenantDb(org, async (db) => {
      await db.$executeRaw`UPDATE pharmacy_waha_sessions SET "portalCodes"=true WHERE "organizationId"=${org}`;
      await db.pharmacyCustomer.update({ where: { id: customer }, data: { whatsappOptIn: false } });
    });
    await expect(send(input)).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
    const hour = new Date().getUTCHours(),
      off = hour > 12 ? 24 - hour : -hour;
    await withTenantDb(org, async (db) => {
      await db.pharmacyCustomer.update({ where: { id: customer }, data: { whatsappOptIn: true } });
      await db.organization.update({
        where: { id: org },
        data: { timezone: off === 0 ? 'UTC' : 'Etc/GMT' + (off > 0 ? '-' : '+') + Math.abs(off) },
      });
    });
    await expect(send(input)).resolves.toMatchObject({ acceptedByProvider: true });
    await expect(send(input)).rejects.toMatchObject({ reason: 'WAHA_POLICY' });
    expect(attempts - before).toBe(1);
  });
  it('sends a requested receipt during quiet hours but stops waiting after ten minutes', async () => {
    const { org, customer } = await fixture();
    const time = new Date();
    const hour = time.getUTCHours();
    const offset = hour > 12 ? 24 - hour : -hour;
    const zone = offset === 0 ? 'UTC' : 'Etc/GMT' + (offset > 0 ? '-' : '+') + Math.abs(offset);
    await withTenantDb(org, (db) =>
      db.organization.update({ where: { id: org }, data: { timezone: zone } })
    );
    const receipt = async () => {
      const entry: MessageLogEntry = {
        organizationId: org,
        customerId: customer,
        kind: 'RECEIPT_LINK',
        dedupeKey: randomUUID(),
      };
      const id = (await claimMessageLog({ ...entry, direction: 'OUTBOUND', status: 'PENDING' }))!;
      const outcome = await sendClaimedMessage(entry, id, () =>
        guardedWahaSend(org, phone, 'receiptLink', { text: 'Synthetic receipt' }, time)
      );
      return { id, outcome };
    };
    const before = attempts;
    expect((await receipt()).outcome).toBe('SENT');
    const queued = await receipt();
    expect(queued.outcome).toBe('DEFERRED');
    await withTenantDb(
      org,
      (db) =>
        db.$executeRaw`UPDATE pharmacy_waha_sessions SET status='STOPPED' WHERE "organizationId"=${org}`
    );
    await drainWahaDeferred(org, ['RECEIPT_LINK'], 10, new Date(+time + 11 * 60_000));
    const log = await withTenantDb(org, (db) =>
      db.pharmacyMessageLog.findUniqueOrThrow({ where: { id: queued.id } })
    );
    expect(log).toMatchObject({
      status: 'FAILED',
      error: 'WAHA_RECEIPT_EXPIRED',
      earliestSendAt: null,
    });
    expect(attempts - before).toBe(1);
  });

  it('keeps an authenticated restriction even when a newer session status arrived first', async () => {
    const { org, row } = await fixture();
    const timestamp = Date.now();
    const status = (time: number, restricted: boolean) => ({
      event: 'session.status',
      session: row.sessionName,
      id: randomUUID(),
      timestamp: time,
      payload: {
        name: row.sessionName,
        status: restricted ? 'FAILED' : 'WORKING',
        data: { messageCapping: { cappingStatus: restricted ? 'CAPPED' : 'OK' } },
      },
    });
    expect(await webhook(row, status(timestamp, false))).toBe(200);
    expect(await webhook(row, status(timestamp - 1000, true))).toBe(200);
    const state = await withTenantDb(org, (db) => readWahaSession(db, org));
    expect({ status: state?.status, code: state?.restrictionCode }).toEqual({
      status: 'WORKING',
      code: 475,
    });
  });

  it.each(['day', 'minute'])(
    'reserves the last %s slot just once during concurrent sends',
    async (period) => {
      mode = 'ok';
      const { org, customer } = await fixture();
      await withTenantDb(org, async (db) => {
        await db.pharmacyMessageLog.create({
          data: {
            organizationId: org,
            customerId: customer,
            direction: 'INBOUND',
            kind: 'OPT_IN',
            status: 'RECEIVED',
            dedupeKey: randomUUID(),
          },
        });
        await db.$executeRaw`UPDATE pharmacy_waha_sessions SET "perMinute"=${period === 'day' ? 60 : 1},"perDay"=${period === 'day' ? 1 : 100} WHERE "organizationId"=${org}`;
      });
      const before = attempts;
      const outcomes = await Promise.allSettled(
        Array.from({ length: 2 }, () =>
          guardedWahaSend(org, phone, 'test', { text: 'Synthetic notice' })
        )
      );
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(attempts - before).toBe(1);
    }
  );
});
