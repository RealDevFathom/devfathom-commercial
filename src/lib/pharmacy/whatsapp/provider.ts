import { WahaWhatsAppProvider, readWahaWording, type WahaWording } from './waha-provider';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * PH-B3 — pharmacy WhatsApp provider seam. `PHARMACY_WHATSAPP_PROVIDER`
 * selects Meta WhatsApp Cloud API, an organization-bound WAHA session, or
 * the default offline mock. See docs/pharmacy/whatsapp.md for configuration.
 */

export type WhatsAppTemplateKey =
  | 'refillReminder'
  | 'khataReminder'
  /** DEV-16 utility template: branch, receipt no, total, method and a hosted link only. */
  | 'receiptLink'
  /** DEV-79 utility template: branch, request date and an opaque reference only. */
  | 'backInStock'
  /** DEV-15 authentication template: the customer app sign-in code only. */
  | 'portalSignInCode';
export type WhatsAppTemplateLanguage = 'en' | 'ur';

/**
 * Placeholders an approved khata template may carry. `name` and `balance` are
 * required; DEV-76 adds the local due date and the branch's Raast / wallet
 * destination (`payTo`). None of them can name a medicine.
 */
export const KHATA_TEMPLATE_PARAMETERS = ['name', 'balance', 'dueDate', 'payTo'] as const;
export type KhataTemplateParameter = (typeof KHATA_TEMPLATE_PARAMETERS)[number];
export type KhataParameterOrder = readonly KhataTemplateParameter[];

export type WhatsAppConfig = {
  provider: 'meta' | 'mock' | 'waha';
  wahaWording?: WahaWording;
  accessToken: string | null;
  phoneNumberId: string | null;
  /** Explicit owner of this deployment's configured sender. */
  organizationId?: string | null;
  /** WhatsApp Business Account id whose account-health webhooks this tenant owns. */
  businessAccountId?: string | null;
  appSecret: string | null;
  verifyToken: string | null;
  graphVersion: string;
  templateLanguage: string;
  /** Owner approval for live Meta sends; credentials alone never enable sending. */
  liveSendApproved: boolean;
  templates: Record<WhatsAppTemplateKey, string | null>;
  khataTemplates: Record<WhatsAppTemplateLanguage, string | null>;
  khataParameterOrder: Record<WhatsAppTemplateLanguage, KhataParameterOrder | null>;
  reminderLeadDays: number;
};

export type WhatsAppSendResult = {
  providerMessageId: string;
  /** True only for a real provider acknowledgement; mock preparation is false. */
  acceptedByProvider?: boolean;
};

export type WhatsAppInboundMessage = {
  providerMessageId: string;
  /** Sender WhatsApp id: international digits without `+` (e.g. 923001234567). */
  from: string;
  text: string;
  receivedAt: Date;
  phoneNumberId: string | null;
};

export interface WhatsAppProvider {
  readonly name: 'meta' | 'mock' | 'waha';
  sendMedia?(input: {
    to: string;
    bytes: Uint8Array;
    mime: 'application/pdf' | 'image/png' | 'image/jpeg';
  }): Promise<WhatsAppSendResult>;
  sendTemplate(input: {
    to: string;
    template: WhatsAppTemplateKey;
    language?: WhatsAppTemplateLanguage;
    parameters: string[];
  }): Promise<WhatsAppSendResult>;
  sendText(input: { to: string; body: string }): Promise<WhatsAppSendResult>;
  /** Verifies Meta's `X-Hub-Signature-256` HMAC over the raw request body. Fails closed. */
  verifyWebhook(rawBody: string | Uint8Array, signatureHeader: string | null): boolean;
  parseInbound(payload: unknown): WhatsAppInboundMessage[];
}

export class WhatsAppProviderError extends Error {
  constructor(
    readonly reason:
      | 'NOT_CONFIGURED'
      | 'TEMPLATE_NOT_CONFIGURED'
      | 'SEND_FAILED'
      | 'WAHA_POLICY'
      | 'WAHA_DISCONNECTED'
      | 'WAHA_RECEIPT_EXPIRED'
      | 'NOT_ON_WHATSAPP',
    detail?: string,
    readonly definitive = reason !== 'SEND_FAILED',
    readonly httpStatus?: number
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = 'WhatsAppProviderError';
  }
}

type Env = Record<string, string | undefined>;

function envValue(env: Env, key: string): string | null {
  const value = env[key]?.trim();
  return value ? value : null;
}

function isKhataTemplateParameter(value: string): value is KhataTemplateParameter {
  return (KHATA_TEMPLATE_PARAMETERS as readonly string[]).includes(value);
}

/**
 * A comma-separated placeholder order such as `name,balance,dueDate,payTo`.
 * Each key appears at most once and `name` and `balance` are mandatory; any
 * unknown or repeated key fails closed.
 */
function parameterOrder(value: string | null): KhataParameterOrder | null {
  if (value === null) return null;
  const keys = value.split(',').map((key) => key.trim());
  if (!keys.every(isKhataTemplateParameter)) return null;
  if (new Set(keys).size !== keys.length) return null;
  if (!keys.includes('name') || !keys.includes('balance')) return null;
  return keys;
}

function englishKhataParameterOrder(value: string | null): KhataParameterOrder | null {
  // An omitted value keeps the established English contract, but an explicitly
  // invalid value must fail closed rather than silently selecting an order.
  return value === null ? ['name', 'balance'] : parameterOrder(value);
}

/**
 * Meta language code for a template send. English keeps the deployment's configured
 * English locale (e.g. `en_US`) so existing approved templates still resolve.
 */
export function templateLanguageCode(
  config: Pick<WhatsAppConfig, 'templateLanguage'>,
  language?: WhatsAppTemplateLanguage
): string {
  if (language === 'ur') return 'ur';
  if (language === 'en')
    return /^en(_|$)/.test(config.templateLanguage) ? config.templateLanguage : 'en';
  return config.templateLanguage;
}

export function readWhatsAppConfig(env: Env = process.env): WhatsAppConfig {
  const selected = envValue(env, 'PHARMACY_WHATSAPP_PROVIDER');
  const leadDays = Number(envValue(env, 'PHARMACY_WHATSAPP_REMINDER_LEAD_DAYS') ?? 3);
  const config: WhatsAppConfig = {
    provider: selected === 'waha' ? 'waha' : selected === 'meta' ? 'meta' : 'mock',
    accessToken: envValue(env, 'PHARMACY_WHATSAPP_ACCESS_TOKEN'),
    phoneNumberId: envValue(env, 'PHARMACY_WHATSAPP_PHONE_NUMBER_ID'),
    organizationId: envValue(env, 'PHARMACY_WHATSAPP_ORGANIZATION_ID'),
    businessAccountId: envValue(env, 'PHARMACY_WHATSAPP_BUSINESS_ACCOUNT_ID'),
    appSecret: envValue(env, 'PHARMACY_WHATSAPP_APP_SECRET'),
    verifyToken: envValue(env, 'PHARMACY_WHATSAPP_VERIFY_TOKEN'),
    graphVersion: envValue(env, 'PHARMACY_WHATSAPP_GRAPH_VERSION') ?? 'v21.0',
    templateLanguage: envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_LANGUAGE') ?? 'en',
    liveSendApproved: envValue(env, 'PHARMACY_WHATSAPP_LIVE_SEND') === 'approved',
    templates: {
      refillReminder: envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_REFILL_REMINDER'),
      khataReminder:
        envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_EN') ??
        envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER'),
      // DEV-79: utility template whose body names no drug, salt or category.
      backInStock: envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_BACK_IN_STOCK'),
      // DEV-15: an approved Meta AUTHENTICATION template (one code parameter, copy-code button).
      portalSignInCode: envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_PORTAL_SIGN_IN_CODE'),
      receiptLink: envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_RECEIPT_LINK'),
    },
    khataTemplates: {
      en:
        envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_EN') ??
        envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER'),
      ur: envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_UR'),
    },
    khataParameterOrder: {
      // Preserve the established English template contract.
      en: englishKhataParameterOrder(
        envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_EN_PARAMETERS')
      ),
      // Urdu has no safe implicit contract: both approval name and placeholder order are explicit.
      ur: parameterOrder(envValue(env, 'PHARMACY_WHATSAPP_TEMPLATE_KHATA_REMINDER_UR_PARAMETERS')),
    },
    reminderLeadDays:
      Number.isSafeInteger(leadDays) && leadDays >= 0 && leadDays <= 30 ? leadDays : 3,
  };
  if (config.provider === 'waha') {
    config.organizationId = null;
    config.phoneNumberId = null;
    config.wahaWording = readWahaWording(env);
    const language = config.templateLanguage === 'ur' ? 'ur' : 'en';
    for (const key of Object.keys(config.templates) as WhatsAppTemplateKey[]) {
      config.templates[key] = config.wahaWording[key]?.[language] ? 'waha-' + key : null;
    }
    for (const lang of ['en', 'ur'] as const)
      config.khataTemplates[lang] = config.wahaWording.khataReminder?.[lang]
        ? 'waha-khata-' + lang
        : null;
  }
  return config;
}

export function bindWhatsAppTenant(config: WhatsAppConfig, organizationId: string): WhatsAppConfig {
  return config.provider === 'waha' ? { ...config, organizationId } : config;
}
export function hasWhatsAppSender(config: WhatsAppConfig) {
  return config.provider === 'waha'
    ? Boolean(config.organizationId)
    : Boolean(config.phoneNumberId);
}

export async function isWhatsAppSenderConnected(config: WhatsAppConfig, db?: ScopedDb) {
  if (config.provider !== 'waha') return hasWhatsAppSender(config);
  const organizationId = config.organizationId;
  if (!organizationId) return false;
  const { readWahaSession } = await import('./waha-session');
  const { decryptSecret } = await import('@/lib/secret-crypto');
  const session = db
    ? await readWahaSession(db, organizationId)
    : await (
        await import('@/lib/tenancy/scoped-db')
      ).withTenantDb(organizationId, (tx) => readWahaSession(tx, organizationId));
  return (
    session?.status === 'WORKING' && !decryptSecret(session.encryptedApiKey).startsWith('unissued:')
  );
}

export function verifyMetaSignature(
  appSecret: string | null,
  rawBody: string | Uint8Array,
  signatureHeader: string | null
): boolean {
  if (!appSecret || !signatureHeader?.startsWith('sha256=')) return false;
  const expected = Buffer.from(
    createHmac('sha256', appSecret).update(rawBody).digest('hex'),
    'utf8'
  );
  const received = Buffer.from(signatureHeader.slice('sha256='.length).toLowerCase(), 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Extracts text messages from a Meta Cloud API `whatsapp_business_account`
 * webhook payload. Status callbacks, media and malformed entries are ignored.
 */
export function parseMetaInbound(payload: unknown): WhatsAppInboundMessage[] {
  const root = record(payload);
  if (!root || root.object !== 'whatsapp_business_account') return [];
  const messages: WhatsAppInboundMessage[] = [];
  for (const entry of list(root.entry)) {
    for (const change of list(record(entry)?.changes)) {
      const value = record(record(change)?.value);
      if (!value) continue;
      const phoneNumberId = record(value.metadata)?.phone_number_id;
      for (const raw of list(value.messages)) {
        const message = record(raw);
        const body = record(message?.text)?.body;
        if (
          !message ||
          message.type !== 'text' ||
          typeof message.id !== 'string' ||
          typeof message.from !== 'string' ||
          !/^\d{8,15}$/.test(message.from) ||
          typeof body !== 'string'
        )
          continue;
        const seconds = Number(message.timestamp);
        if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8_640_000_000_000) continue;
        messages.push({
          providerMessageId: message.id,
          from: message.from,
          text: body.slice(0, 1000),
          receivedAt: new Date(seconds * 1000),
          phoneNumberId: typeof phoneNumberId === 'string' ? phoneNumberId : null,
        });
      }
    }
  }
  return messages;
}

export class MetaWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'meta' as const;

  constructor(
    private readonly config: WhatsAppConfig,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private async post(body: Record<string, unknown>): Promise<WhatsAppSendResult> {
    const { accessToken, phoneNumberId, graphVersion } = this.config;
    if (!accessToken || !phoneNumberId) throw new WhatsAppProviderError('NOT_CONFIGURED');
    const response = await this.fetchImpl(
      `https://graph.facebook.com/${encodeURIComponent(graphVersion)}/${encodeURIComponent(phoneNumberId)}/messages`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
        signal: AbortSignal.timeout(10_000),
      }
    );
    const json = (await response.json().catch(() => null)) as {
      messages?: Array<{ id?: unknown }>;
    } | null;
    const id = json?.messages?.[0]?.id;
    if (!response.ok || typeof id !== 'string') {
      throw new WhatsAppProviderError(
        'SEND_FAILED',
        `HTTP ${response.status}`,
        !response.ok && response.status >= 400 && response.status < 500 && response.status !== 408,
        response.status
      );
    }
    return { providerMessageId: id, acceptedByProvider: true };
  }

  sendTemplate(input: {
    to: string;
    template: WhatsAppTemplateKey;
    language?: WhatsAppTemplateLanguage;
    parameters: string[];
  }) {
    const language = templateLanguageCode(this.config, input.language);
    const name =
      input.template === 'khataReminder' && input.language
        ? this.config.khataTemplates[input.language]
        : this.config.templates[input.template];
    if (!name) return Promise.reject(new WhatsAppProviderError('TEMPLATE_NOT_CONFIGURED'));
    return this.post({
      to: input.to,
      type: 'template',
      template: {
        name,
        language: { code: language },
        components: [
          {
            type: 'body',
            parameters: input.parameters.map((text) => ({ type: 'text', text })),
          },
          // Authentication templates carry the code again on their copy-code button.
          ...(input.template === 'portalSignInCode'
            ? [
                {
                  type: 'button',
                  sub_type: 'url',
                  index: '0',
                  parameters: [{ type: 'text', text: input.parameters[0] ?? '' }],
                },
              ]
            : []),
        ],
      },
    });
  }

  sendText(input: { to: string; body: string }) {
    return this.post({
      to: input.to,
      type: 'text',
      text: { preview_url: false, body: input.body },
    });
  }

  verifyWebhook(rawBody: string | Uint8Array, signatureHeader: string | null) {
    return verifyMetaSignature(this.config.appSecret, rawBody, signatureHeader);
  }

  parseInbound(payload: unknown) {
    return parseMetaInbound(payload);
  }
}

export type MockWhatsAppCall =
  | {
      kind: 'template';
      to: string;
      template: WhatsAppTemplateKey;
      templateName: string;
      language: string;
      parameters: string[];
    }
  | { kind: 'text'; to: string; body: string };

/** Records every send in memory; never performs network I/O. */
export class MockWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'mock' as const;
  readonly calls: MockWhatsAppCall[] = [];
  private sequence = 0;

  constructor(private readonly config: WhatsAppConfig) {}

  private nextId() {
    this.sequence += 1;
    return { providerMessageId: `mock-wamid-${this.sequence}`, acceptedByProvider: false };
  }

  async sendTemplate(input: {
    to: string;
    template: WhatsAppTemplateKey;
    language?: WhatsAppTemplateLanguage;
    parameters: string[];
  }) {
    const language = templateLanguageCode(this.config, input.language);
    const templateName =
      input.template === 'khataReminder' && input.language
        ? this.config.khataTemplates[input.language]
        : this.config.templates[input.template];
    if (!templateName) throw new WhatsAppProviderError('TEMPLATE_NOT_CONFIGURED');
    this.calls.push({
      kind: 'template',
      ...input,
      parameters: [...input.parameters],
      templateName,
      language,
    });
    return this.nextId();
  }

  async sendText(input: { to: string; body: string }) {
    this.calls.push({ kind: 'text', ...input });
    return this.nextId();
  }

  verifyWebhook(rawBody: string | Uint8Array, signatureHeader: string | null) {
    return verifyMetaSignature(this.config.appSecret, rawBody, signatureHeader);
  }

  parseInbound(payload: unknown) {
    return parseMetaInbound(payload);
  }
}

/** Provider selected by `PHARMACY_WHATSAPP_PROVIDER` (default `mock`). */
export function createWhatsAppProvider(
  config: WhatsAppConfig = readWhatsAppConfig()
): WhatsAppProvider {
  if (config.provider === 'waha') return new WahaWhatsAppProvider(config);
  if (config.provider !== 'meta') return new MockWhatsAppProvider(config);
  const provider = new MetaWhatsAppProvider(config);
  if (config.liveSendApproved) return provider;
  // Without explicit owner approval (PHARMACY_WHATSAPP_LIVE_SEND=approved), Meta credentials
  // alone cannot enable sending for any caller.
  const disabled = async (): Promise<WhatsAppSendResult> => {
    throw new WhatsAppProviderError(
      'NOT_CONFIGURED',
      'Live sending is disabled pending owner approval.'
    );
  };
  return {
    name: 'meta',
    sendText: disabled,
    sendTemplate: disabled,
    verifyWebhook: provider.verifyWebhook.bind(provider),
    parseInbound: provider.parseInbound.bind(provider),
  };
}
