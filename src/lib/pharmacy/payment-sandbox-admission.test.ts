import { afterEach, describe, expect, it, vi } from 'vitest';
import { paymentSandboxAdmitted } from './payment-sandbox-admission';

const disposableDatabase = 'wha1364_business_disposable_20261008';
const databaseUrl = `postgresql://fixture@localhost:55625/${disposableDatabase}`;
const admittedEnv = { PHARMACY_PAYMENT_SANDBOX_ADMITTED: 'true', DATABASE_URL: databaseUrl };

afterEach(() => vi.unstubAllEnvs());

describe('paymentSandboxAdmitted', () => {
  it.each([
    ['localhost', '', 'postgresql'],
    ['127.0.0.1', '', 'postgresql'],
    ['localhost', '_0', 'postgres'],
    ['127.0.0.1', '_fixture123', 'postgresql'],
  ])('admits %s with suffix "%s" using %s', (host, suffix, scheme) => {
    expect(
      paymentSandboxAdmitted({
        ...admittedEnv,
        DATABASE_URL: `${scheme}://fixture@${host}:55625/${disposableDatabase}${suffix}`,
      })
    ).toBe(true);
  });

  it.each([undefined, '', 'false', '0', '-1', '1', 'TRUE', ' true', 'true '])(
    'refuses flag %s even with the disposable database',
    (flag) => {
      expect(
        paymentSandboxAdmitted({ ...admittedEnv, PHARMACY_PAYMENT_SANDBOX_ADMITTED: flag })
      ).toBe(false);
    }
  );

  it.each([
    ['missing URL', undefined],
    ['empty URL', ''],
    ['unparseable URL', 'not a URL'],
    ['relative URL', `/${disposableDatabase}`],
    ['empty hostname', `postgresql:///${disposableDatabase}`],
    [
      'non-loopback hostname',
      `postgresql://fixture@db.example.invalid:55625/${disposableDatabase}`,
    ],
    [
      'IPv6 loopback outside the allowlist',
      `postgresql://fixture@[::1]:55625/${disposableDatabase}`,
    ],
    ['missing port', `postgresql://fixture@localhost/${disposableDatabase}`],
    ['zero port', `postgresql://fixture@localhost:0/${disposableDatabase}`],
    ['negative port', `postgresql://fixture@localhost:-1/${disposableDatabase}`],
    ['port below the allowed value', `postgresql://fixture@localhost:55624/${disposableDatabase}`],
    ['port above the allowed value', `postgresql://fixture@localhost:55626/${disposableDatabase}`],
    ['maximum port', `postgresql://fixture@localhost:65535/${disposableDatabase}`],
    ['out-of-range port', `postgresql://fixture@localhost:65536/${disposableDatabase}`],
    ['no database name', 'postgresql://fixture@localhost:55625/'],
    ['different database', 'postgresql://fixture@localhost:55625/synthetic_catalogue'],
    ['empty suffix', `${databaseUrl}_`],
    ['uppercase suffix', `${databaseUrl}_Fixture`],
    ['multiple suffix segments', `${databaseUrl}_fixture_extra`],
    ['trailing slash', `${databaseUrl}/`],
  ])('refuses %s even when explicitly enabled', (_name, url) => {
    expect(paymentSandboxAdmitted({ ...admittedEnv, DATABASE_URL: url })).toBe(false);
  });

  it('reads process settings at call time when no environment is supplied', () => {
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('PHARMACY_PAYMENT_SANDBOX_ADMITTED', undefined);
    expect(paymentSandboxAdmitted()).toBe(false);

    vi.stubEnv('PHARMACY_PAYMENT_SANDBOX_ADMITTED', 'true');
    expect(paymentSandboxAdmitted()).toBe(true);

    vi.stubEnv('DATABASE_URL', undefined);
    expect(paymentSandboxAdmitted()).toBe(false);
  });

  it('does not fall back to process settings for an explicit empty environment', () => {
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('PHARMACY_PAYMENT_SANDBOX_ADMITTED', 'true');

    expect(paymentSandboxAdmitted({})).toBe(false);
  });
});
