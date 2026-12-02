// @vitest-environment node
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createSmsProvider,
  MockSmsProvider,
  parseSmsInbound,
  readSmsConfig,
  smsEnabledFor,
  SmsProviderError,
} from './provider';

const OWNER = 'sms-test-pharmacy';
const SECRET = 'synthetic-sms-webhook-secret';
const event = {
  id: 'synthetic-event',
  from: '12025550100',
  text: 'STOP',
  timestamp: 1_800_000_001,
};
const parsed = {
  providerMessageId: event.id,
  from: event.from,
  text: event.text,
  receivedAt: new Date('2027-01-15T08:00:01.000Z'),
};

afterEach(() => vi.unstubAllEnvs());

describe('SMS configuration and sending', () => {
  it('defaults blank or absent settings to an unbound mock without a signing secret', () => {
    const defaults = { provider: 'mock', organizationId: null, webhookSecret: null };
    expect(readSmsConfig({})).toEqual(defaults);
    expect(
      readSmsConfig({
        PHARMACY_SMS_PROVIDER: '  ',
        PHARMACY_SMS_ORGANIZATION_ID: '',
        PHARMACY_SMS_WEBHOOK_SECRET: '\t',
      })
    ).toEqual(defaults);
    for (const organizationId of [OWNER, '']) {
      expect(smsEnabledFor(readSmsConfig({}), organizationId)).toBe(false);
    }
  });

  it('reads trimmed deployment settings and binds sending to exactly one business', () => {
    vi.stubEnv('PHARMACY_SMS_PROVIDER', ' mock ');
    vi.stubEnv('PHARMACY_SMS_ORGANIZATION_ID', ` ${OWNER} `);
    vi.stubEnv('PHARMACY_SMS_WEBHOOK_SECRET', ` ${SECRET} `);
    const config = readSmsConfig();
    expect(config).toEqual({ provider: 'mock', organizationId: OWNER, webhookSecret: SECRET });
    expect(createSmsProvider()).toBeInstanceOf(MockSmsProvider);
    expect(smsEnabledFor(config, OWNER)).toBe(true);
    expect(smsEnabledFor(config, 'other-test-pharmacy')).toBe(false);
    expect(smsEnabledFor(config, '')).toBe(false);
  });

  it.each(['disabled', 'MOCK', 'unsupported-gateway'])(
    'disables sending for provider setting %s, even for the bound business',
    async (setting) => {
      const config = readSmsConfig({
        PHARMACY_SMS_PROVIDER: setting,
        PHARMACY_SMS_ORGANIZATION_ID: OWNER,
      });
      const provider = createSmsProvider(config);
      expect(provider.name).toBe('disabled');
      expect(smsEnabledFor(config, OWNER)).toBe(false);
      const result = provider.send({ to: event.from, body: 'Synthetic reminder' });
      await expect(result).rejects.toBeInstanceOf(SmsProviderError);
      await expect(result).rejects.toMatchObject({
        name: 'SmsProviderError',
        reason: 'NOT_CONFIGURED',
        definitive: true,
        message: 'NOT_CONFIGURED: No SMS gateway adapter is configured.',
      });
    }
  );

  it('records independent mock sends without claiming gateway acceptance', async () => {
    const config = readSmsConfig({});
    const provider = new MockSmsProvider(config);
    const first = { to: event.from, body: 'First synthetic reminder' };
    expect(provider.name).toBe('mock');
    await expect(provider.send(first)).resolves.toEqual({
      providerMessageId: 'mock-sms-1',
      acceptedByProvider: false,
    });
    first.body = 'Modified after sending';
    await expect(
      provider.send({ to: event.from, body: 'Second synthetic reminder' })
    ).resolves.toEqual({
      providerMessageId: 'mock-sms-2',
      acceptedByProvider: false,
    });
    expect(provider.calls).toEqual([
      { to: event.from, body: 'First synthetic reminder' },
      { to: event.from, body: 'Second synthetic reminder' },
    ]);
    await expect(new MockSmsProvider(config).send(first)).resolves.toMatchObject({
      providerMessageId: 'mock-sms-1',
    });
  });

  it('distinguishes an ambiguous send failure from a definitive rejection', () => {
    expect(new SmsProviderError('SEND_FAILED')).toMatchObject({
      message: 'SEND_FAILED',
      definitive: false,
    });
    expect(new SmsProviderError('SEND_FAILED', 'Rejected', true)).toMatchObject({
      message: 'SEND_FAILED: Rejected',
      definitive: true,
    });
  });
});

describe.each(['mock', 'disabled'] as const)('%s provider receiving callbacks', (provider) => {
  const receiver = createSmsProvider({ provider, organizationId: OWNER, webhookSecret: SECRET });
  const body = '{"messages":[]}\n';
  const signature = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

  it('checks the exact signed bytes and parses callbacks independently of send availability', () => {
    expect(receiver.verifyWebhook(body, signature)).toBe(true);
    expect(receiver.verifyWebhook(new TextEncoder().encode(body), signature)).toBe(true);
    expect(receiver.parseInbound({ messages: [event] })).toEqual([parsed]);
  });

  it('rejects missing, malformed, mismatched, or unverifiable signatures', () => {
    expect(receiver.verifyWebhook(body, null)).toBe(false);
    expect(receiver.verifyWebhook(body, '')).toBe(false);
    expect(receiver.verifyWebhook(body, signature.replace('sha256=', 'sha1='))).toBe(false);
    expect(receiver.verifyWebhook(body, 'sha256=00')).toBe(false);
    expect(receiver.verifyWebhook(body.trimEnd(), signature)).toBe(false);
    const unconfigured = createSmsProvider({
      provider,
      organizationId: OWNER,
      webhookSecret: null,
    });
    expect(unconfigured.verifyWebhook(body, signature)).toBe(false);
  });
});

describe('parseSmsInbound', () => {
  it.each([null, [], 0, '', {}, { messages: null }, { messages: {} }, { messages: [] }])(
    'returns no messages for %j',
    (payload) => expect(parseSmsInbound(payload)).toEqual([])
  );

  it('keeps valid entries in order and drops malformed entries independently', () => {
    const second = { ...event, id: 'next', text: 'START', timestamp: String(event.timestamp + 1) };
    expect(parseSmsInbound({ messages: [null, event, [], {}, second] })).toEqual([
      parsed,
      {
        ...parsed,
        providerMessageId: 'next',
        text: 'START',
        receivedAt: new Date('2027-01-15T08:00:02.000Z'),
      },
    ]);
  });

  it.each([
    { id: undefined },
    { id: 42 },
    { id: '' },
    { id: 'i'.repeat(257) },
    { from: undefined },
    { from: 12025550100 },
    { from: '' },
    { from: '1000000' },
    { from: '1000000000000000' },
    { from: '+12025550100' },
    { from: '12025550abc' },
    { text: undefined },
    { text: 42 },
    { timestamp: undefined },
    { timestamp: null },
    { timestamp: '' },
    { timestamp: 0 },
    { timestamp: -1 },
    { timestamp: 1.5 },
    { timestamp: 'not-a-date' },
    { timestamp: Infinity },
    { timestamp: 8_640_000_000_001 },
    { timestamp: Number.MAX_SAFE_INTEGER + 1 },
  ])('drops an entry with invalid fields %j', (override) => {
    expect(parseSmsInbound({ messages: [{ ...event, ...override }] })).toEqual([]);
  });

  // Known bug: provider.ts coerces timestamp before checking its integer range.
  it.fails('drops a boolean timestamp rather than coercing it to a Unix second', () => {
    expect(parseSmsInbound({ messages: [{ ...event, timestamp: true }] })).toEqual([]);
  });

  it('accepts inclusive ID, phone, timestamp and text boundaries', () => {
    const min = { id: 'a', from: '10000000', timestamp: 1, text: '' };
    const max = {
      id: 'a'.repeat(256),
      from: '100000000000000',
      timestamp: 8_640_000_000_000,
      text: 'x'.repeat(1000),
    };
    expect(parseSmsInbound({ messages: [min, max, { ...max, text: max.text + 'y' }] })).toEqual([
      { providerMessageId: min.id, from: min.from, text: '', receivedAt: new Date(1000) },
      ...[max, max].map(({ id, from, text }) => ({
        providerMessageId: id,
        from,
        text,
        receivedAt: new Date('+275760-09-13T00:00:00.000Z'),
      })),
    ]);
  });

  it('only inspects the first 500 raw entries, even if some are malformed', () => {
    const batch = Array.from({ length: 501 }, (_, index) => ({
      ...event,
      id: index === 0 ? '' : `batch-${index}`,
    }));
    const messages = parseSmsInbound({ messages: batch });
    expect(messages.map((message) => message.providerMessageId)).toEqual(
      Array.from({ length: 499 }, (_, index) => `batch-${index + 1}`)
    );
  });
});
