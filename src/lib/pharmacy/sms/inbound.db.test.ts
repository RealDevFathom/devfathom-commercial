// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { writePatientConsent } from '@/lib/pharmacy/consent-writer';
import { withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { handleInboundSmsMessage } from './inbound';
import { SMS_REPLIES } from './messages';
import { MockSmsProvider, readSmsConfig } from './provider';

const url = process.env.TEST_DATABASE_URL;
const describeDatabase = url ? describe : describe.skip;
const now = new Date('2026-11-01T12:00:00.000Z');
const sender = '12025550100';

const callback = (text: string, age = 0) => ({
  providerMessageId: randomUUID(),
  from: sender,
  text,
  receivedAt: new Date(+now - age),
});

// The handler commits its own transactions. Each case gets fresh synthetic tenant IDs.
async function fixture(phones: Array<{ phone: string; active?: boolean }> = []) {
  const organizationId = `sms_test_${randomUUID()}`;
  const customers = await withTenantDb(organizationId, async (tx) => {
    await tx.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic SMS tests',
        displayName: 'Synthetic SMS tests',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
      },
    });
    const rows = [];
    for (const { phone, active = true } of phones) {
      const patient = await tx.pharmacyPatient.create({
        data: { organizationId, displayName: 'Synthetic SMS fixture', phone },
      });
      rows.push(
        await tx.pharmacyCustomer.create({
          data: {
            organizationId,
            patientId: patient.id,
            displayName: 'Synthetic SMS fixture',
            active,
          },
        })
      );
    }
    return rows;
  });
  return { organizationId, customers };
}

describeDatabase('SMS consent and replay claims under PostgreSQL RLS', () => {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', url);
    await assertRlsEnforcingRole(withPlatformDb);
  });

  afterAll(async () => {
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it('commits the STOP claim and versioned changes before sending a single acknowledgement', async () => {
    const {
      organizationId,
      customers: [customer],
    } = await fixture([{ phone: `+${sender}` }]);
    const stop = callback('STOP');
    const provider = new MockSmsProvider(readSmsConfig({}));
    const initial = await withTenantDb(organizationId, async (tx) => {
      const purposes = [
        { purpose: 'MARKETING', channel: 'EMAIL' },
        { purpose: 'LOYALTY', channel: 'IN_PERSON' },
        { purpose: 'REMINDERS', channel: 'WHATSAPP' },
      ] as const;
      const rows = [];
      for (const purpose of purposes) {
        rows.push(
          await writePatientConsent(
            tx,
            organizationId,
            'synthetic-staff',
            {
              ...purpose,
              patientId: customer!.patientId,
              granted: true,
            },
            new Date(+now - 1)
          )
        );
      }
      return rows;
    });
    const originalSend = provider.send.bind(provider);
    let atSend: unknown;
    const send = vi.spyOn(provider, 'send').mockImplementation(async (input) => {
      atSend = await withTenantDb(organizationId, async (tx) => ({
        inbound: await tx.pharmacyMessageLog.findFirst({
          where: { dedupeKey: `sms-in:${stop.providerMessageId}` },
          select: { status: true, customerId: true },
        }),
        consent: await tx.patientConsent.findMany({
          where: { granted: false },
          orderBy: { purpose: 'asc' },
          select: {
            purpose: true,
            channel: true,
            version: true,
            supersedesId: true,
            source: true,
            recordedByUserId: true,
            recordedAt: true,
            revokedAt: true,
          },
        }),
      }));
      return originalSend(input);
    });

    await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
      'OPTED_OUT'
    );
    await expect(
      handleInboundSmsMessage(organizationId, provider, { ...stop, text: 'START' }, now)
    ).resolves.toBe('DUPLICATE');
    const evidence = {
      source: 'REPLY',
      recordedByUserId: 'sms:0100',
      recordedAt: now,
      revokedAt: now,
    };
    expect(atSend).toEqual({
      inbound: { status: 'RECEIVED', customerId: customer!.id },
      consent: [
        { ...evidence, purpose: 'REMINDERS', channel: 'SMS', version: 1, supersedesId: null },
        {
          ...evidence,
          purpose: 'LOYALTY',
          channel: 'IN_PERSON',
          version: 2,
          supersedesId: initial[1]!.id,
        },
        {
          ...evidence,
          purpose: 'MARKETING',
          channel: 'EMAIL',
          version: 2,
          supersedesId: initial[0]!.id,
        },
      ],
    });
    expect(send).toHaveBeenCalledExactlyOnceWith({ to: sender, body: SMS_REPLIES.optedOut });
    await withTenantDb(organizationId, async (tx) => {
      expect(await tx.patientConsent.count()).toBe(6);
      expect(
        await tx.pharmacyMessageLog.findMany({
          orderBy: { direction: 'asc' },
          select: {
            channel: true,
            direction: true,
            kind: true,
            status: true,
            phoneLast4: true,
            error: true,
            providerMessageId: true,
          },
        })
      ).toEqual([
        {
          channel: 'SMS',
          direction: 'INBOUND',
          kind: 'OPT_OUT',
          status: 'RECEIVED',
          phoneLast4: '0100',
          error: null,
          providerMessageId: stop.providerMessageId,
        },
        {
          channel: 'SMS',
          direction: 'OUTBOUND',
          kind: 'CONSENT_ACK',
          status: 'IGNORED',
          phoneLast4: '0100',
          error: 'MOCK_PREPARED',
          providerMessageId: 'mock-sms-1',
        },
      ]);
    });
  });

  it('isolates sender lookup and makes the same gateway ID independent per business', async () => {
    const a = await fixture([{ phone: `+${sender}` }]);
    const b = await fixture([{ phone: '+12025550101' }]);
    const start = callback('START');
    const provider = new MockSmsProvider(readSmsConfig({}));
    await expect(handleInboundSmsMessage(b.organizationId, provider, start, now)).resolves.toBe(
      'UNKNOWN_SENDER'
    );
    await expect(handleInboundSmsMessage(a.organizationId, provider, start, now)).resolves.toBe(
      'OPTED_IN'
    );
    expect(provider.calls).toEqual([{ to: sender, body: SMS_REPLIES.optedIn }]);
    await withTenantDb(b.organizationId, async (tx) => {
      expect(await tx.patientConsent.findMany()).toEqual([]);
      expect(
        await tx.pharmacyMessageLog.findMany({
          select: { status: true, error: true, customerId: true },
        })
      ).toEqual([{ status: 'IGNORED', error: 'UNKNOWN_SENDER', customerId: null }]);
    });
    await withTenantDb(a.organizationId, async (tx) => {
      expect(
        await tx.patientConsent.findMany({
          select: { patientId: true, purpose: true, channel: true, granted: true },
        })
      ).toEqual([
        {
          patientId: a.customers[0]!.patientId,
          purpose: 'REMINDERS',
          channel: 'SMS',
          granted: true,
        },
      ]);
    });
  });

  it.each([
    { name: 'same last four but different phone', phones: [{ phone: '+12035550100' }] },
    { name: 'inactive customer', phones: [{ phone: `+${sender}`, active: false }] },
    {
      name: 'formatted duplicate sender',
      phones: [{ phone: sender }, { phone: '+1 (202) 555 01 00' }],
    },
    { name: 'ambiguous active customers', phones: [{ phone: `+${sender}` }, { phone: sender }] },
  ])('refuses $name without writing consent or sending', async ({ phones }) => {
    const { organizationId } = await fixture(phones);
    const provider = new MockSmsProvider(readSmsConfig({}));
    await expect(
      handleInboundSmsMessage(organizationId, provider, callback('START'), now)
    ).resolves.toBe('UNKNOWN_SENDER');
    expect(provider.calls).toEqual([]);
    await withTenantDb(organizationId, async (tx) => {
      expect(await tx.patientConsent.count()).toBe(0);
      expect(
        await tx.pharmacyMessageLog.findFirst({
          select: { customerId: true, status: true, error: true },
        })
      ).toEqual({ customerId: null, status: 'IGNORED', error: 'UNKNOWN_SENDER' });
    });
  });

  it('rolls back a future callback claim and processes the same callback once its timestamp is valid', async () => {
    const { organizationId } = await fixture([{ phone: `+${sender}` }]);
    const start = callback('START', -1);
    const provider = new MockSmsProvider(readSmsConfig({}));
    await expect(handleInboundSmsMessage(organizationId, provider, start, now)).rejects.toThrow(
      'Invalid consent timestamp.'
    );
    await withTenantDb(organizationId, async (tx) => {
      expect(await tx.pharmacyMessageLog.count()).toBe(0);
      expect(await tx.patientConsent.count()).toBe(0);
    });
    expect(provider.calls).toEqual([]);
    await expect(
      handleInboundSmsMessage(organizationId, provider, start, start.receivedAt)
    ).resolves.toBe('OPTED_IN');
    expect(provider.calls).toHaveLength(1);
  });

  it('persists STOP despite a failed acknowledgement and does not resend on replay', async () => {
    const { organizationId } = await fixture([{ phone: `+${sender}` }]);
    const stop = callback('STOP');
    const provider = new MockSmsProvider(readSmsConfig({}));
    const send = vi
      .spyOn(provider, 'send')
      .mockRejectedValue(new Error('synthetic transport timeout'));
    await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
      'OPTED_OUT'
    );
    await expect(handleInboundSmsMessage(organizationId, provider, stop, now)).resolves.toBe(
      'DUPLICATE'
    );
    expect(send).toHaveBeenCalledTimes(1);
    await withTenantDb(organizationId, async (tx) => {
      expect(
        await tx.patientConsent.findMany({
          select: { purpose: true, channel: true, granted: true, revokedAt: true },
        })
      ).toEqual([{ purpose: 'REMINDERS', channel: 'SMS', granted: false, revokedAt: now }]);
      expect(
        await tx.pharmacyMessageLog.findFirst({
          where: { direction: 'OUTBOUND' },
          select: { status: true, error: true },
        })
      ).toEqual({ status: 'PENDING', error: 'UNKNOWN_PROVIDER_OUTCOME' });
    });
  });

  it.each([true, false])(
    'keeps STOP on a timestamp tie (START received first: %s)',
    async (startFirst) => {
      const { organizationId } = await fixture([{ phone: `+${sender}` }]);
      const provider = new MockSmsProvider(readSmsConfig({}));
      const start = callback('START');
      const stop = callback('STOP');
      const events = startFirst ? [start, stop] : [stop, start];
      const outcomes = [];
      for (const event of events) {
        outcomes.push(await handleInboundSmsMessage(organizationId, provider, event, now));
      }
      expect(outcomes).toEqual(
        startFirst ? ['OPTED_IN', 'OPTED_OUT'] : ['OPTED_OUT', 'STALE_CONSENT']
      );
      await withTenantDb(organizationId, async (tx) => {
        expect(
          await tx.patientConsent.findMany({
            orderBy: { version: 'asc' },
            select: { granted: true, revokedAt: true, version: true },
          })
        ).toEqual(
          startFirst
            ? [
                { granted: true, revokedAt: null, version: 1 },
                { granted: false, revokedAt: now, version: 2 },
              ]
            : [{ granted: false, revokedAt: now, version: 1 }]
        );
      });
      expect(provider.calls.map(({ body }) => body)).toEqual(
        startFirst ? [SMS_REPLIES.optedIn, SMS_REPLIES.optedOut] : [SMS_REPLIES.optedOut]
      );
    }
  );

  it('honors the latest START when an older STOP is delivered after an already-granted START', async () => {
    const { organizationId } = await fixture([{ phone: `+${sender}` }]);
    const provider = new MockSmsProvider(readSmsConfig({}));
    for (const event of [callback('START', 3000), callback('START', 1000)]) {
      await expect(handleInboundSmsMessage(organizationId, provider, event, now)).resolves.toBe(
        'OPTED_IN'
      );
    }
    await expect(
      handleInboundSmsMessage(organizationId, provider, callback('STOP', 2000), now)
    ).resolves.toBe('STALE_CONSENT');
    // Only the two opt-in acknowledgements: the overridden STOP sends no opt-out text.
    expect(provider.calls.map(({ body }) => body)).toEqual([
      SMS_REPLIES.optedIn,
      SMS_REPLIES.optedIn,
    ]);
    const latest = await withTenantDb(organizationId, (tx) =>
      tx.patientConsent.findFirst({
        where: { purpose: 'REMINDERS', channel: 'SMS' },
        orderBy: { version: 'desc' },
        select: { granted: true, revokedAt: true },
      })
    );
    expect(latest).toEqual({ granted: true, revokedAt: null });
  });

  it('stores each accepted reply time so only a genuinely newer STOP revokes SMS reminders', async () => {
    const { organizationId } = await fixture([{ phone: `+${sender}` }]);
    const provider = new MockSmsProvider(readSmsConfig({}));
    const first = callback('START', 4000);
    const second = callback('START', 2000);
    const delayedStop = callback('STOP', 3000);
    const delayedStart = callback('START', 2500);
    const newerStop = callback('STOP', 1000);
    expect(await handleInboundSmsMessage(organizationId, provider, first, now)).toBe('OPTED_IN');
    expect(await handleInboundSmsMessage(organizationId, provider, second, now)).toBe('OPTED_IN');
    expect(await handleInboundSmsMessage(organizationId, provider, delayedStop, now)).toBe(
      'STALE_CONSENT'
    );
    expect(await handleInboundSmsMessage(organizationId, provider, delayedStart, now)).toBe(
      'STALE_CONSENT'
    );
    expect(await handleInboundSmsMessage(organizationId, provider, newerStop, now)).toBe(
      'OPTED_OUT'
    );
    await withTenantDb(organizationId, async (tx) => {
      expect(
        await tx.patientConsent.findMany({
          where: { purpose: 'REMINDERS', channel: 'SMS' },
          orderBy: { version: 'asc' },
          select: { version: true, granted: true, recordedAt: true, revokedAt: true },
        })
      ).toEqual([
        { version: 1, granted: true, recordedAt: first.receivedAt, revokedAt: null },
        { version: 2, granted: true, recordedAt: second.receivedAt, revokedAt: null },
        {
          version: 3,
          granted: false,
          recordedAt: newerStop.receivedAt,
          revokedAt: newerStop.receivedAt,
        },
      ]);
      // Other channels keep their own version sequence; nothing was written there.
      expect(await tx.patientConsent.count({ where: { channel: { not: 'SMS' } } })).toBe(0);
    });
  });
});
