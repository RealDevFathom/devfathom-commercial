import { expect, it } from 'vitest';
import { deliveryNotice } from './waha-staff-notice';
it('explains a known failure and gives staff a different instruction for an uncertain delivery', () => {
  expect(deliveryNotice('NOT_ON_WHATSAPP')).toContain('not on WhatsApp');
  expect(deliveryNotice('UNKNOWN')).toContain('before trying another channel');
  expect(deliveryNotice('ACCEPTED')).toBeNull();
});

it('uses a fixed operator callback origin for a locally published container', async () => {
  const { wahaWebhookUrl } = await import('./waha-session');
  const original = process.env.PHARMACY_WAHA_WEBHOOK_ORIGIN;
  try {
    process.env.PHARMACY_WAHA_WEBHOOK_ORIGIN = 'http://host.docker.internal:3105';
    expect(wahaWebhookUrl(null, 'routing-id')).toBe(
      'http://host.docker.internal:3105/api/pharmacy/whatsapp/webhook?endpoint=routing-id'
    );
    process.env.PHARMACY_WAHA_WEBHOOK_ORIGIN = 'https://example.invalid/other';
    expect(wahaWebhookUrl(null, 'routing-id')).toBeNull();
  } finally {
    if (original === undefined) delete process.env.PHARMACY_WAHA_WEBHOOK_ORIGIN;
    else process.env.PHARMACY_WAHA_WEBHOOK_ORIGIN = original;
  }
});

it('explains that a zero cap is an owner pause', () => {
  expect(deliveryNotice('OWNER_PAUSED')).toContain('owner paused');
});

it.each([
  ['WAHA_QUIET_HOURS', 'outside 9 am to 10 pm'],
  ['WAHA_MINUTE_CAP', 'per-minute limit reached'],
  ['WAHA_DAILY_CAP', 'daily limit reached'],
  ['WAHA_FIRST_CONTACT', 'spacing new customer conversations'],
  ['WAHA_OWNER_PAUSED', 'owner paused'],
  ['WAHA_RESTRICTED', 'restricted the pharmacy number'],
  ['WAHA_WAIT_CONNECTION', 'connection'],
])('explains a %s hold in staff language', (reason, message) => {
  expect(deliveryNotice(reason)).toContain(message);
});

it('names the expired receipt and offers SMS only for the configured tenant', async () => {
  const { readSmsConfig, smsEnabledFor } = await import('../sms/provider');
  const fake = readSmsConfig({
    PHARMACY_SMS_PROVIDER: 'mock',
    PHARMACY_SMS_ORGANIZATION_ID: 'synthetic',
  });
  expect(
    deliveryNotice('WAHA_RECEIPT_EXPIRED', {
      receiptNumber: 42,
      smsAvailable: smsEnabledFor(fake, 'synthetic'),
    })
  ).toContain(
    'Receipt #42 could not be sent on WhatsApp within 10 minutes. Choose Print receipt or use the configured SMS fallback'
  );
  expect(
    deliveryNotice('WAHA_RECEIPT_EXPIRED', {
      receiptNumber: 42,
      smsAvailable: smsEnabledFor(fake, 'other'),
    })
  ).toBe('Receipt #42 could not be sent on WhatsApp within 10 minutes. Choose Print receipt.');
});

it('explains the final opt-out without calling it a hold', () => {
  expect(deliveryNotice('OPTED_OUT_BEFORE_SEND')).toBe('Not sent: customer opted out.');
});
