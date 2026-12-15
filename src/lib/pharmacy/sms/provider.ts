import { verifyMetaSignature } from '../whatsapp/provider';

/**
 * DEV-87 — pharmacy SMS gateway seam. The Pakistani aggregator is chosen later;
 * until an adapter exists `PHARMACY_SMS_PROVIDER` accepts only `mock` (the
 * default, which never touches the network). Any other value disables sending.
 * SMS is a utility fallback only: refill-due, order-ready and khata-due.
 */

export type SmsConfig = {
  provider: 'mock' | 'disabled';
  /** Explicit owner of this deployment's configured SMS sender. */
  organizationId: string | null;
  /** HMAC secret the gateway signs inbound (STOP/START) callbacks with. */
  webhookSecret: string | null;
};

export type SmsSendResult = {
  providerMessageId: string;
  /** True only for a real gateway acknowledgement; mock preparation is false. */
  acceptedByProvider?: boolean;
};

export type SmsInboundMessage = {
  providerMessageId: string;
  /** Sender MSISDN: international digits without `+` (e.g. 923001234567). */
  from: string;
  text: string;
  receivedAt: Date;
};

export interface SmsProvider {
  readonly name: 'mock' | 'disabled';
  send(input: { to: string; body: string }): Promise<SmsSendResult>;
  /** Verifies `sha256=<hex>` HMAC over the raw callback body. Fails closed. */
  verifyWebhook(rawBody: string | Uint8Array, signatureHeader: string | null): boolean;
  parseInbound(payload: unknown): SmsInboundMessage[];
}

export class SmsProviderError extends Error {
  constructor(
    readonly reason: 'NOT_CONFIGURED' | 'SEND_FAILED',
    detail?: string,
    readonly definitive = reason !== 'SEND_FAILED'
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = 'SmsProviderError';
  }
}

type Env = Record<string, string | undefined>;

function envValue(env: Env, key: string): string | null {
  const value = env[key]?.trim();
  return value ? value : null;
}

export function readSmsConfig(env: Env = process.env): SmsConfig {
  const provider = envValue(env, 'PHARMACY_SMS_PROVIDER');
  return {
    provider: provider === null || provider === 'mock' ? 'mock' : 'disabled',
    organizationId: envValue(env, 'PHARMACY_SMS_ORGANIZATION_ID'),
    webhookSecret: envValue(env, 'PHARMACY_SMS_WEBHOOK_SECRET'),
  };
}

/** SMS fallback runs only for the organization explicitly bound to the sender. */
export function smsEnabledFor(config: SmsConfig, organizationId: string): boolean {
  return config.provider !== 'disabled' && config.organizationId === organizationId;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Strict zoned ISO-8601 instant. Every field is range-checked against the real
 * calendar (no Feb 30, no 24:00, no leap second) and a zone is mandatory, so the
 * engine's lenient `Date.parse` never decides consent order.
 */
function isoInstant(value: string): number | null {
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, sec, frac = '', sign, oh, om] = match;
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, sec].map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  if (sign) {
    if (Number(oh) > 23 || Number(om) > 59) return null;
    offsetMinutes = (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om));
  }
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute, second, Number(frac.padEnd(3, '0')));
  return utc.getTime() - offsetMinutes * 60_000;
}

/**
 * Consent ordering depends on this instant, so only a positive whole number of
 * Unix seconds (number or digit string) or a strict zoned ISO-8601 instant is
 * accepted. Booleans, arrays and other values `Number()` would coerce are refused.
 */
function smsTimestamp(value: unknown): Date | null {
  let ms: number | null;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{1,16}$/.test(value))) {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8_640_000_000_000) return null;
    ms = seconds * 1000;
  } else if (typeof value === 'string') {
    ms = isoInstant(value);
    if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  } else return null;
  return new Date(ms);
}

/**
 * Gateway-neutral inbound shape: `{ "messages": [{ "id", "from", "text",
 * "timestamp" }] }` with a unix-seconds (or zoned ISO-8601) timestamp. An aggregator adapter maps
 * its own callback onto this; malformed entries are ignored.
 */
export function parseSmsInbound(payload: unknown): SmsInboundMessage[] {
  const root = record(payload);
  if (!root || !Array.isArray(root.messages)) return [];
  const messages: SmsInboundMessage[] = [];
  for (const raw of root.messages.slice(0, 500)) {
    const message = record(raw);
    if (
      !message ||
      typeof message.id !== 'string' ||
      message.id.length < 1 ||
      message.id.length > 256 ||
      typeof message.from !== 'string' ||
      !/^\d{8,15}$/.test(message.from) ||
      typeof message.text !== 'string'
    )
      continue;
    const receivedAt = smsTimestamp(message.timestamp);
    if (!receivedAt) continue;
    messages.push({
      providerMessageId: message.id,
      from: message.from,
      text: message.text.slice(0, 1000),
      receivedAt,
    });
  }
  return messages;
}

/** Records every send in memory; never performs network I/O. */
export class MockSmsProvider implements SmsProvider {
  readonly name = 'mock' as const;
  readonly calls: Array<{ to: string; body: string }> = [];
  private sequence = 0;

  constructor(private readonly config: SmsConfig) {}

  async send(input: { to: string; body: string }) {
    this.calls.push({ ...input });
    this.sequence += 1;
    return { providerMessageId: `mock-sms-${this.sequence}`, acceptedByProvider: false };
  }

  verifyWebhook(rawBody: string | Uint8Array, signatureHeader: string | null) {
    return verifyMetaSignature(this.config.webhookSecret, rawBody, signatureHeader);
  }

  parseInbound(payload: unknown) {
    return parseSmsInbound(payload);
  }
}

/** Provider selected by `PHARMACY_SMS_PROVIDER` (default `mock`). */
export function createSmsProvider(config: SmsConfig = readSmsConfig()): SmsProvider {
  if (config.provider === 'mock') return new MockSmsProvider(config);
  return {
    name: 'disabled',
    send: async () => {
      throw new SmsProviderError('NOT_CONFIGURED', 'No SMS gateway adapter is configured.');
    },
    verifyWebhook: (rawBody, signatureHeader) =>
      verifyMetaSignature(config.webhookSecret, rawBody, signatureHeader),
    parseInbound: parseSmsInbound,
  };
}
