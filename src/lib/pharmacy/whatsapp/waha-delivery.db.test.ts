// @vitest-environment node
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/pharmacy/whatsapp/webhook/route';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { decryptSecret } from '@/lib/secret-crypto';
import { claimMessageLog, sendClaimedMessage, type MessageLogEntry } from './message-log';
import { drainWahaDeferred } from './waha-deferred';
import { guardedWahaSend } from './waha-policy';
import { prepareWahaSession, readWahaSession } from './waha-session';
import { wahaMessageId } from './waha-client';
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

  it('sends fifty claimed refill reminders in order at one per minute', async () => {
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
  }, 45_000);

  it('holds restock until 09:00 and sends daily overflow the next day', async () => {
    const queue = await timedQueue(1);
    const queued = await queue.claim('BACK_IN_STOCK', new Date('2026-11-30T08:30:00Z'));
    expect(queued.result).toBe('DEFERRED');
    expect(await queue.log(queued.id)).toMatchObject({
      status: 'DEFERRED',
      error: 'WAHA_QUIET_HOURS',
      earliestSendAt: new Date('2026-11-30T09:00:00Z'),
    });
    expect(
      (await drainWahaDeferred(queue.org, ['BACK_IN_STOCK'], 10, new Date('2026-11-30T08:59:00Z')))
        .sent
    ).toBe(0);
    expect(
      (await drainWahaDeferred(queue.org, ['BACK_IN_STOCK'], 10, new Date('2026-11-30T09:00:00Z')))
        .sent
    ).toBe(1);
    const overflow = await queue.claim('BACK_IN_STOCK', new Date('2026-11-30T09:03:00Z'));
    expect(overflow.result).toBe('DEFERRED');
    expect(await queue.log(overflow.id)).toMatchObject({
      status: 'DEFERRED',
      error: 'WAHA_DAILY_CAP',
      earliestSendAt: new Date('2026-12-01T09:00:00Z'),
    });
    expect(
      (await drainWahaDeferred(queue.org, ['BACK_IN_STOCK'], 10, new Date('2026-12-01T09:00:00Z')))
        .sent
    ).toBe(1);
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
    expect(await webhook(a.row, event)).toBe(200);
    expect(await webhook(a.row, { ...event, id: randomUUID() })).toBe(200);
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
